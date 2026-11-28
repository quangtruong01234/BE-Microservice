import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Cron, CronExpression } from "@nestjs/schedule";
import {
  Brackets,
  EntityManager,
  In,
  IsNull,
  LessThan,
  Like,
  Not,
  QueryFailedError,
  Repository,
  SelectQueryBuilder,
} from "typeorm";
import { Order, OrderStatus } from "./entity/order.entity";
import { OrderOutbox } from "./entity/order-outbox.entity";
import { OrderStatusHistory } from "./entity/order-status-history.entity";
import {
  PaymentMethod,
  PaginatedResponse,
  generatePublicId,
  isPublicId,
  isRmqPublisherLive,
  toCsvHeader,
  toCsvRows,
  startOfVnDay,
  endOfVnDay,
  startOfVnDayBefore,
  vnWallClockShiftMinutes,
  escapeLikeTerm,
  toContainsLikePattern,
} from "@app/common";
import { PUBLIC_ID_PREFIXES } from "libs/constant/public-id.constant";
import { CachedService } from "@app/cached";
import { HttpService } from "@nestjs/axios";
import { ClientProxy } from "@nestjs/microservices";
import { catchError, firstValueFrom, throwError, timeout } from "rxjs";
import { OrderItem } from "./entity/order_item.entity";
import { CartItem } from "./entity/cart-item.entity";
import { EVENT } from "@app/common/constants/event";
import { EXCHANGE } from "@app/common/constants/exchange";
import { INVENTORY_MESSAGE_PATTERNS } from "libs/constant/message-pattern-inventory.constant";
import { USER_MESSAGE_PATTERN } from "libs/constant/message-pattern.constant";
import { PRODUCT_MESSAGE_PATTERNS } from "libs/constant/message-pattern-product.constant";
import { NAME_SERVICE_TCP } from "libs/constant/port-tcp.constant";
import { TCP_TIMEOUT_MS } from "libs/constant/tcp-timeout.constant";
import {
  GHN_DELIVERY_FAIL_STATUS,
  isGhnStatusWithoutLocalStatus,
} from "libs/constant/shipping.constant";
import { generateInvoicePdf, InvoiceParty } from "./invoice/invoice.generator";
import {
  ADMIN_EXPORT_COLUMNS,
  AdminExportRow,
  EXPORT_CHUNK_ROWS,
  EXPORT_MAX_ROWS,
  EXPORT_MAX_WINDOW_DAYS,
  ONE_DAY_MS,
  SELLER_EXPORT_COLUMNS,
  SellerExportRow,
  formatExportTimestamp,
} from "./export/seller-orders.export";
import { GhnService } from "./ghn/ghn.service";
import {
  GhnOrderDetail,
  GhnReceiverUpdate,
  GhnResolvedAddress,
  GhnShippingItem,
  ShippingFeePreview,
} from "./ghn/ghn.types";
import { Channel } from "amqplib";
import { randomUUID } from "crypto";
import {
  ShippingHistory,
  ShippingHistoryType,
  ShippingPayloadSummary,
} from "./entity/shipping-history.entity";
import {
  OrderReturnRequest,
  RefundStatus,
  ReturnRequestStatus,
} from "./entity/order-return-request.entity";
import { Voucher, VoucherDiscountType } from "./entity/voucher.entity";
import { VoucherRedemption } from "./entity/voucher-redemption.entity";
import {
  ORDER_MESSAGE,
  VOUCHER_MESSAGE,
  VOUCHER_INELIGIBLE_REASON,
  VoucherIneligibleReason,
} from "libs/constant/response-message.constant";
import {
  ReserveStockManyResult,
  StockReservationItem,
  TransitionStockManyResult,
  AdminGhnOrderListQuery,
  AdminGhnOrderListItem,
  AdminGhnOrderDetail,
  AdminGhnSyncResult,
  AnalyticsQuery,
  RevenuePoint,
  TopProduct,
  OrderAnalytics,
  AdminGhnActionType,
  AdminGhnActionResult,
  AdminGhnUpdateCodResult,
  AdminGhnReceiverUpdateInput,
  AdminGhnUpdateReceiverResult,
  GhnStatusApplyResult,
  ReturnRequestView,
  AvailableVoucher,
  VoucherEvaluation,
  VoucherEvaluationContext,
  VoucherPreview,
  CheckoutVoucher,
  CheckoutVoucherPlan,
  SellerOrdersExportQuery,
  AdminOrdersExportQuery,
  OrderExportScope,
  OrderExportCaps,
  ExportSellerLabel,
  TopSellingQuery,
  TopSellingSeller,
  TopSellingProduct,
  OrderTimeline,
  OrderTimelineEvent,
} from "./orders.types";
import { apportionByWeight } from "./voucher/apportion-discount";

/** Sum of a per-seller amount map. */
function sumMapValues(valueByKey: Map<number, number>): number {
  let total = 0;
  for (const amount of valueByKey.values()) {
    total += amount;
  }
  return total;
}

/**
 * What each seller still charges for goods once its shop voucher is off — the
 * base a platform voucher is priced against and the weight its discount is
 * split by (VOUCHER-SHOP-01 phase 2). Shared by checkout and the basket list
 * so the list can never price a platform row against a different base.
 */
function buildRemainingBySellerId(
  subtotalBySellerId: Map<number, number>,
  shopDiscountBySellerId: Map<number, number>,
): Map<number, number> {
  const remainingBySellerId = new Map<number, number>();
  for (const [sellerId, subtotal] of subtotalBySellerId) {
    const shopDiscount = shopDiscountBySellerId.get(sellerId) ?? 0;
    remainingBySellerId.set(
      sellerId,
      Math.max(Math.round(subtotal) - shopDiscount, 0),
    );
  }
  return remainingBySellerId;
}

/**
 * Every code behind an order's `discountAmount`, for display (invoice, CSV):
 * the shop code, then the platform code when both applied (VOUCHER-SHOP-01
 * phase 2), joined with " + ".
 */
function formatOrderVoucherCodes(
  order: Pick<Order, "voucherCode" | "platformVoucherCode">,
): string | null {
  const codes = [order.voucherCode, order.platformVoucherCode].filter(
    (code): code is string => Boolean(code),
  );
  return codes.length ? codes.join(" + ") : null;
}

/** How many owed events one outbox tick drains before yielding (RESIL-02). */
const ORDER_OUTBOX_BATCH_SIZE = 50;

/** How long a delivered outbox row is kept as an audit trail before pruning. */
const ORDER_OUTBOX_RETENTION_DAYS = 7;

/** How many abandoned orders one stale-reservation sweep tick cancels. */
const ORDER_STALE_SWEEP_BATCH_SIZE = 25;

/** Redis key prefix for the remaining-redemptions counter of a capped voucher. */
const VOUCHER_QUOTA_KEY_PREFIX = "voucher:quota:";

/**
 * Hard cap on the buyer-facing basket voucher list. It runs on every checkout
 * page view and a buyer can only apply one code, so an unbounded list would be
 * pure overhead.
 */
const VOUCHER_AVAILABLE_LIST_LIMIT = 50;

/**
 * How long the Redis mirror of a voucher's remaining redemptions lives.
 * Short on purpose: SQL is the source of truth, so the counter only has to
 * outlive a burst. Every lapse re-seeds it from `usage_limit - used_count`,
 * which erases any drift a failed refund left behind (VOUCHER-CONC-01).
 */
const VOUCHER_QUOTA_TTL_SECONDS = 300;

/**
 * Compare two nullable voucher caps where NULL means "no limit". The new value
 * is STRICTER when it introduces a limit that did not exist before, or lowers
 * one that did — the direction VOUCHER-EDIT-01 refuses on a redeemed voucher.
 */
function isStricterCap(current: number | null, next: number | null): boolean {
  if (next === null) {
    return false;
  }
  return current === null || next < current;
}

/**
 * GHN-FAIL-NTF-02: order states in which a missed delivery attempt must NOT be
 * announced to the buyer, because nothing will be redelivered. Each one is
 * reachable while a waybill is still live (a failed GHN cancel leaves one
 * running), so the attempt — and its webhook — is real even though the order
 * is finished.
 */
const NO_REDELIVERY_STATUSES = new Set<OrderStatus>([
  OrderStatus.CANCELED,
  OrderStatus.COMPLETED,
  OrderStatus.REFUNDED,
]);

/**
 * RAIL-RANK-01: the orders that count as a sale for the storefront rankings.
 * Everything the buyer committed to and has not backed out of — PENDING (an
 * unpaid online checkout) and CANCELED / RETURN_REQUESTED / REFUNDED are out.
 * Wider than analytics' COMPLETED-only on purpose: an order takes days to
 * complete, and a "what is selling now" rail that lags a week is not that.
 */
const TOP_SELLING_STATUSES: OrderStatus[] = [
  OrderStatus.CONFIRMED,
  OrderStatus.PROCESSING,
  OrderStatus.SHIPPED,
  OrderStatus.DELIVERING,
  OrderStatus.COMPLETED,
];
const TOP_SELLING_WINDOW_DAYS = 30;
const TOP_SELLING_MAX_ROWS = 50;

/**
 * GHN-ETA-01: turn the ISO 8601 UTC timestamp GHN quotes into a Date for the
 * `expected_delivery_time` column.
 *
 * Returns null for anything the column cannot hold: an absent value, an
 * unparseable one, and GHN's zero date (`0001-01-01T00:00:00Z`, its way of
 * saying "no ETA"), which is below MySQL's DATETIME floor and would otherwise
 * fail the write. An ETA is decoration — it must never break a waybill.
 */
function toExpectedDeliveryDate(value: string | null): Date | null {
  if (!value) {
    return null;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || parsed.getUTCFullYear() < 2000) {
    return null;
  }
  return parsed;
}

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    @Inject(EXCHANGE.RMQ_PUBLISHER_CHANNEL)
    private readonly fanoutChannel: Channel | null,
    private readonly httpService: HttpService,
    @Inject(NAME_SERVICE_TCP.INVENTORY_SERVICE)
    private readonly inventoryClient: ClientProxy,
    @Inject(NAME_SERVICE_TCP.USER_SERVICE)
    private readonly userClient: ClientProxy,
    @Inject(NAME_SERVICE_TCP.PRODUCT_SERVICE)
    private readonly productClient: ClientProxy,
    // @Inject("PAYMENTS_SERVICE") private readonly paymentClient: ClientProxy,
    @InjectRepository(Order)
    private readonly orderRepository: Repository<Order>,
    @InjectRepository(OrderItem)
    private readonly orderItemRepository: Repository<OrderItem>,
    @InjectRepository(OrderOutbox)
    private readonly outboxRepository: Repository<OrderOutbox>,
    @InjectRepository(ShippingHistory)
    private readonly shippingHistoryRepository: Repository<ShippingHistory>,
    @InjectRepository(OrderReturnRequest)
    private readonly returnRequestRepository: Repository<OrderReturnRequest>,
    @InjectRepository(Voucher)
    private readonly voucherRepository: Repository<Voucher>,
    @InjectRepository(VoucherRedemption)
    private readonly voucherRedemptionRepository: Repository<VoucherRedemption>,
    private readonly ghnService: GhnService,
    private readonly cachedService: CachedService,
    @InjectRepository(OrderStatusHistory)
    private readonly statusHistoryRepository: Repository<OrderStatusHistory>,
  ) {}

  async onModuleInit(): Promise<void> {
    // Warm the outbound TCP sockets so the first checkout does not pay the
    // connect cost. Best-effort by design: a peer that is not listening YET
    // (parallel boot, rolling restart, pm2 starting all 10 apps at once) must
    // not take this service down — ClientProxy reconnects lazily on the first
    // send anyway. This matters since RESIL-02 added the missing app.init():
    // before it, this hook never ran at all, so an unhandled ECONNREFUSED here
    // would be a brand-new crash-on-boot with a mutual product<->orders
    // deadlock (each refuses to start while the other is down).
    await Promise.all([
      this.warmTcpClient("inventory", this.inventoryClient),
      this.warmTcpClient("user", this.userClient),
      this.warmTcpClient("product", this.productClient),
    ]);
  }

  private async warmTcpClient(
    serviceName: string,
    client: ClientProxy,
  ): Promise<void> {
    try {
      await client.connect();
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : "unknown transport error";
      this.logger.warn(
        `Could not pre-connect to the ${serviceName} service (${message}) — connecting lazily on the first call instead.`,
      );
    }
  }

  async placeOrder(
    userId: number,
    paymentMethod: PaymentMethod,
    shippingAddress: string,
    items: Array<{
      productId: number;
      productPublicId?: string | null;
      productName: string;
      quantity: number;
      price: number;
      sellerId?: number;
      skuId?: number | null;
      tierIdx?: number[];
      weight?: number;
      productImage?: string | null;
      skuLabel?: string | null;
    }>,
    voucherCodes: string[] = [],
    ghnAddress?: GhnResolvedAddress,
  ): Promise<Order> {
    // Single-seller path: gateway enriches every item with the same sellerId
    const sellerId = items[0]?.sellerId;
    if (!sellerId) {
      throw new BadRequestException(ORDER_MESSAGE.ITEMS_MISSING_SELLER_ID);
    }
    // 1. Check stock in inventory for all items
    await this.assertStockAvailable(items);
    const itemsTotal = items.reduce(
      (sum, item) => sum + item.price * item.quantity,
      0,
    );
    // F3: validate + price the vouchers (if any) against the goods subtotal
    // before reserving stock so an invalid code fails fast. The redemptions are
    // consumed atomically inside the create transaction below. Single-seller
    // path, so the seller's slice IS the whole basket — but a shop voucher
    // issued by a DIFFERENT shop still has to be rejected, which is what
    // passing the map (not just the total) buys.
    const voucherPlan = await this.resolveCheckoutVouchers(
      userId,
      voucherCodes,
      new Map([[sellerId, itemsTotal]]),
    );
    const discountAmount = voucherPlan.totalDiscount;
    // VOUCHER-CONC-01: take the quota slot HERE — before the GHN round trip and
    // before any stock is reserved. On a flash voucher the DB cap alone rejects
    // the losers only at the very end, after each of them has already burnt an
    // outbound GHN call and a reservation that then has to be compensated. The
    // Redis counter turns that into a rejection that costs one round trip.
    const claimedVoucherIds =
      await this.claimCheckoutVoucherQuotas(voucherPlan);

    let order: Order;
    let outboxRow: OrderOutbox;
    let reservedKey: string | null = null;
    try {
      // Shipping fee from GHN preview is added to the order total so the
      // payment (COD or gateway) charges goods + shipping in one amount
      const shippingFee = await this.getShippingFeeOrZero(
        shippingAddress,
        paymentMethod === PaymentMethod.COD ? itemsTotal : 0,
        items,
        ghnAddress,
      );
      // Discount applies to goods only — never to shipping — and can never drive
      // the total below the shipping fee.
      const total = itemsTotal - discountAmount + shippingFee;
      const reservationKey = randomUUID();
      await this.reserveOrderItems(items, reservationKey);
      // Only from here on is there a reservation to compensate: a failing
      // reserve already rolls back its own partial holds.
      reservedKey = reservationKey;
      const created = await this.orderRepository.manager.transaction(
        async (manager) => {
          const savedOrder = await manager.save(
            manager.create(Order, {
              publicId: generatePublicId(PUBLIC_ID_PREFIXES.ORDER),
              userId,
              sellerId,
              total,
              paymentMethod,
              shippingAddress,
              shippingFee,
              codAmount: paymentMethod === PaymentMethod.COD ? total : null,
              reservationKey,
              toDistrictId: ghnAddress?.districtId ?? null,
              toWardCode: ghnAddress?.wardCode ?? null,
              ...this.buildOrderVoucherFields(voucherPlan, sellerId),
            }),
          );
          const orderItems = items.map((item) =>
            manager.create(OrderItem, {
              ...item,
              orderId: savedOrder.id,
              skuId: item.skuId ?? null,
              skuTierIdx: Array.isArray(item.tierIdx)
                ? JSON.stringify(item.tierIdx)
                : null,
            }),
          );
          await manager.save(OrderItem, orderItems);
          savedOrder.items = orderItems;
          // RESIL-02: the event commits with the order, so a broker outage can
          // no longer leave a live order that nobody downstream heard about.
          const outbox = await this.enqueueOrderCreatedEvent(
            manager,
            savedOrder,
          );
          // VOUCHER-CONC-01: redeem LAST. The conditional UPDATE below takes an
          // exclusive row lock on the voucher that every concurrent checkout of
          // the same code queues behind, and the lock is only released at
          // commit — so on a hot code this statement's position decides the
          // whole endpoint's throughput. Keep it the last thing before commit;
          // it used to also span the order-items and outbox inserts.
          await this.redeemCheckoutVouchers(
            manager,
            voucherPlan,
            userId,
            new Map([[sellerId, savedOrder]]),
          );
          return { savedOrder, outbox };
        },
      );
      order = created.savedOrder;
      outboxRow = created.outbox;
    } catch (error) {
      if (reservedKey) {
        await this.releaseReservedItems(items, reservedKey);
      }
      await this.releaseVoucherQuotas(claimedVoucherIds);
      throw error;
    }

    const isPublished = await this.tryPublishOutboxRow(outboxRow);
    if (!isPublished && order.paymentMethod !== PaymentMethod.COD) {
      // An online payment needs the downstream leg NOW — the client asks for
      // `paymentUrl` immediately after this call, so a poller retry 30s later
      // is not good enough. Cancel and drop the owed event with it.
      await this.discardOutboxRow(outboxRow.id);
      await this.cancelOrderAfterPaymentInitializationFailure(order);
      throw new ServiceUnavailableException(
        ORDER_MESSAGE.PAYMENT_INIT_UNAVAILABLE,
      );
    }

    if (order.paymentMethod === PaymentMethod.COD) {
      try {
        await this.createAndPersistWaybill(order);
      } catch (err) {
        this.logger.error(
          `GHN createShippingOrder failed for order ${order.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
        // order already saved — return without ghnOrderCode, retry later
      }
    }

    return order;
  }

  /**
   * GHN-ETA-01: cut the waybill and persist BOTH values the create response
   * carries — the tracking code and the delivery ETA.
   *
   * All four waybill call sites need the same pair written the same way, and
   * the create response is the only place the ETA arrives for free (the GHN
   * webhook payload carries none), so the write lives here rather than being
   * repeated — and forgotten — per caller. Mutates `order` in place so the
   * caller's in-memory copy matches the row.
   */
  private async createAndPersistWaybill(order: Order): Promise<string> {
    const created = await this.ghnService.createShippingOrder(order);
    const expectedDeliveryTime = toExpectedDeliveryDate(
      created.expectedDeliveryTime,
    );
    await this.orderRepository.update(order.id, {
      ghnOrderCode: created.orderCode,
      expectedDeliveryTime,
    });
    order.ghnOrderCode = created.orderCode;
    order.expectedDeliveryTime = expectedDeliveryTime;
    return created.orderCode;
  }

  /**
   * GHN-ETA-01: refresh the stored ETA from a GHN detail we already fetched.
   *
   * Best-effort on purpose: an ETA that failed to update must never fail the
   * status sync it rode in on. A missing/unusable value LEAVES the stored one
   * alone — GHN dropping the field is not the same as the delivery date being
   * withdrawn, and blanking it would white out the buyer's ETA for no reason.
   */
  private async refreshExpectedDeliveryTime(
    order: Order,
    expectedDeliveryTime: string | null,
  ): Promise<void> {
    const next = toExpectedDeliveryDate(expectedDeliveryTime);
    if (!next || next.getTime() === order.expectedDeliveryTime?.getTime()) {
      return;
    }
    try {
      await this.orderRepository.update(order.id, {
        expectedDeliveryTime: next,
      });
      order.expectedDeliveryTime = next;
    } catch (err) {
      this.logger.warn(
        `[ORDERS] Failed to refresh expected delivery time for order ${order.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // F3: Vouchers / discount codes
  // ---------------------------------------------------------------------------

  private normalizeVoucherCode(code: string): string {
    return code.trim().toUpperCase();
  }

  /**
   * The ONE place the voucher rules live (VOUCHER-SHOP-01).
   *
   * Pure and non-throwing: it reports a verdict, it does not decide an HTTP
   * status. Both consumers go through it — the basket list maps the verdict
   * straight to its response, and {@link validateVoucherForCheckout} throws the
   * matching message when `isEligible` is false. Keeping a second copy of the
   * rules for the list is what would make the list say "eligible" on a code
   * that then 400s at apply.
   *
   * Scope decides what the voucher is priced against: a platform voucher
   * (`sellerId === null`) sees the whole goods subtotal, a shop voucher sees
   * only that seller's slice of the basket — `minOrderAmount` and
   * `maxDiscountAmount` therefore apply to that slice too.
   */
  private evaluateVoucher(
    voucher: Voucher,
    context: VoucherEvaluationContext,
  ): VoucherEvaluation {
    // `?? null` because a row written before the `seller_id` column existed
    // hydrates as undefined on a partial select — that is a platform voucher,
    // not an unowned shop voucher that matches no seller in the basket.
    const ownerSellerId = voucher.sellerId ?? null;
    const applicableSubtotal =
      ownerSellerId === null
        ? context.itemsTotal
        : (context.subtotalBySellerId.get(ownerSellerId) ?? 0);
    const minOrderAmount = Number(voucher.minOrderAmount ?? 0);
    const ineligible = (
      reason: VoucherIneligibleReason,
      amountToAdd = 0,
    ): VoucherEvaluation => ({
      isEligible: false,
      ineligibleReason: reason,
      // Deliberately 0 rather than "what it would give": a fixed 500k voucher
      // on a 40k basket computes to 40k once clamped, which reads as a real
      // offer. The frontend sorts the eligible ones by `discountAmount` and
      // shows `amountToAdd` for the rest.
      discountAmount: 0,
      applicableSubtotal,
      amountToAdd,
    });

    if (!voucher.isActive) {
      return ineligible(VOUCHER_INELIGIBLE_REASON.INACTIVE);
    }
    if (
      ownerSellerId !== null &&
      !context.subtotalBySellerId.has(ownerSellerId)
    ) {
      return ineligible(VOUCHER_INELIGIBLE_REASON.WRONG_SELLER);
    }
    if (voucher.startsAt && context.now < voucher.startsAt) {
      return ineligible(VOUCHER_INELIGIBLE_REASON.NOT_ACTIVE_YET);
    }
    if (voucher.expiresAt && context.now > voucher.expiresAt) {
      return ineligible(VOUCHER_INELIGIBLE_REASON.EXPIRED);
    }
    if (applicableSubtotal < minOrderAmount) {
      return ineligible(
        VOUCHER_INELIGIBLE_REASON.MIN_ORDER_NOT_MET,
        Math.round(minOrderAmount - applicableSubtotal),
      );
    }
    if (
      voucher.usageLimit !== null &&
      voucher.usedCount >= voucher.usageLimit
    ) {
      return ineligible(VOUCHER_INELIGIBLE_REASON.FULLY_REDEEMED);
    }
    if (
      voucher.perUserLimit !== null &&
      context.userRedemptionCount >= voucher.perUserLimit
    ) {
      return ineligible(VOUCHER_INELIGIBLE_REASON.USER_LIMIT_REACHED);
    }
    const discountAmount = this.computeDiscount(voucher, applicableSubtotal);
    if (discountAmount <= 0) {
      return ineligible(VOUCHER_INELIGIBLE_REASON.NO_DISCOUNT);
    }
    return {
      isEligible: true,
      ineligibleReason: null,
      discountAmount,
      applicableSubtotal,
      amountToAdd: 0,
    };
  }

  /** Map an evaluator verdict onto the exception the HTTP boundary expects. */
  private voucherRejection(
    code: string,
    voucher: Voucher,
    evaluation: VoucherEvaluation,
  ): Error {
    switch (evaluation.ineligibleReason) {
      case VOUCHER_INELIGIBLE_REASON.INACTIVE:
        return new NotFoundException(
          VOUCHER_MESSAGE.NOT_FOUND_OR_INACTIVE(code),
        );
      case VOUCHER_INELIGIBLE_REASON.WRONG_SELLER:
        return new BadRequestException(VOUCHER_MESSAGE.WRONG_SELLER(code));
      case VOUCHER_INELIGIBLE_REASON.NOT_ACTIVE_YET:
        return new BadRequestException(VOUCHER_MESSAGE.NOT_ACTIVE_YET(code));
      case VOUCHER_INELIGIBLE_REASON.EXPIRED:
        return new BadRequestException(VOUCHER_MESSAGE.EXPIRED(code));
      case VOUCHER_INELIGIBLE_REASON.MIN_ORDER_NOT_MET:
        return new BadRequestException(
          VOUCHER_MESSAGE.MIN_ORDER_NOT_MET(
            Number(voucher.minOrderAmount ?? 0),
            code,
          ),
        );
      case VOUCHER_INELIGIBLE_REASON.FULLY_REDEEMED:
        return new BadRequestException(VOUCHER_MESSAGE.FULLY_REDEEMED(code));
      case VOUCHER_INELIGIBLE_REASON.USER_LIMIT_REACHED:
        return new BadRequestException(
          VOUCHER_MESSAGE.USER_LIMIT_REACHED(code),
        );
      default:
        return new BadRequestException(VOUCHER_MESSAGE.NO_DISCOUNT(code));
    }
  }

  /**
   * Validate a voucher against a basket and compute the discount. This is a
   * pure read — it does NOT consume usage. Throws on any rule violation so the
   * caller surfaces a clear 400/404.
   */
  private async validateVoucherForCheckout(
    userId: number,
    rawCode: string,
    itemsTotal: number,
    subtotalBySellerId: Map<number, number>,
  ): Promise<{ voucher: Voucher; discountAmount: number }> {
    const code = this.normalizeVoucherCode(rawCode);
    const voucher = await this.voucherRepository.findOne({ where: { code } });
    if (!voucher) {
      throw new NotFoundException(VOUCHER_MESSAGE.NOT_FOUND_OR_INACTIVE(code));
    }
    // Only counted when a per-user cap exists — the same query saving the
    // pre-refactor code made. The honest count still happens under the row
    // lock in `redeemVoucher`; this one is the fail-fast.
    const userRedemptionCount =
      voucher.perUserLimit !== null
        ? await this.voucherRedemptionRepository.count({
            where: { voucherId: voucher.id, userId },
          })
        : 0;
    const evaluation = this.evaluateVoucher(voucher, {
      itemsTotal,
      subtotalBySellerId,
      userRedemptionCount,
      now: new Date(),
    });
    if (!evaluation.isEligible) {
      throw this.voucherRejection(code, voucher, evaluation);
    }
    return { voucher, discountAmount: evaluation.discountAmount };
  }

  /**
   * Buyer-facing basket voucher list (VOUCHER-SHOP-01): every platform voucher
   * plus every voucher owned by a seller in this cart, each carrying whether it
   * applies right now and why not. Visible is NOT applicable — an ineligible
   * code still fails at `voucher/validate` and at order create; this list is a
   * hint the frontend greys out, never the authority.
   *
   * `appliedCodes` (VOUCHER-AVAIL-STACK-01) are the codes already on the
   * checkout. Each row is rated as the code checkout would see it next to
   * them: a platform row is priced after the applied shop discounts, and a
   * shop row — rated as replacing that seller's applied code — turns
   * `BREAKS_PLATFORM_VOUCHER` when the swap would make the applied platform
   * code stop applying. An applied code that is unknown or ineligible counts
   * as no discount; `voucher/validate` is where it gets its 400.
   */
  async listAvailableVouchers(
    userId: number,
    items: Array<{ price: number; quantity: number; sellerId: number }>,
    appliedCodes: string[] = [],
  ): Promise<{ itemsTotal: number; vouchers: AvailableVoucher[] }> {
    const itemsTotal = items.reduce(
      (sum, item) => sum + item.price * item.quantity,
      0,
    );
    const subtotalBySellerId = this.buildSubtotalBySellerId(items);
    const sellerIds = [...subtotalBySellerId.keys()];

    const candidates = await this.voucherRepository.find({
      where: sellerIds.length
        ? [
            { isActive: true, sellerId: IsNull() },
            { isActive: true, sellerId: In(sellerIds) },
          ]
        : { isActive: true, sellerId: IsNull() },
      order: { createdAt: "DESC" },
      // Bounded on purpose: this runs on every checkout page view, and a
      // buyer cannot use more than a handful of codes anyway.
      take: VOUCHER_AVAILABLE_LIST_LIMIT,
    });
    if (!candidates.length) {
      return { itemsTotal, vouchers: [] };
    }

    const appliedVouchers = await this.findAppliedVouchers(
      appliedCodes,
      candidates,
    );
    const redemptionCountByVoucherId = await this.countRedemptionsByVoucher(
      userId,
      [
        ...new Map(
          [...candidates, ...appliedVouchers].map((voucher) => [
            voucher.id,
            voucher,
          ]),
        ).values(),
      ],
    );
    const now = new Date();
    const evaluate = (
      voucher: Voucher,
      baseTotal: number,
      baseBySellerId: Map<number, number>,
    ): VoucherEvaluation =>
      this.evaluateVoucher(voucher, {
        itemsTotal: baseTotal,
        subtotalBySellerId: baseBySellerId,
        userRedemptionCount: redemptionCountByVoucherId.get(voucher.id) ?? 0,
        now,
      });

    // The applied set as checkout would resolve it: the first shop code per
    // seller and the first platform code (a second one is validate's 400).
    const appliedShopDiscountBySellerId = new Map<number, number>();
    let appliedPlatformVoucher: Voucher | null = null;
    for (const voucher of appliedVouchers) {
      const ownerSellerId = voucher.sellerId ?? null;
      if (ownerSellerId === null) {
        appliedPlatformVoucher ??= voucher;
      } else if (!appliedShopDiscountBySellerId.has(ownerSellerId)) {
        appliedShopDiscountBySellerId.set(
          ownerSellerId,
          evaluate(voucher, itemsTotal, subtotalBySellerId).discountAmount,
        );
      }
    }
    const platformBaseBySellerId = buildRemainingBySellerId(
      subtotalBySellerId,
      appliedShopDiscountBySellerId,
    );
    const platformBaseTotal = sumMapValues(platformBaseBySellerId);
    // Only a platform code that applies right now can be broken by a swap.
    const breakablePlatformVoucher =
      appliedPlatformVoucher !== null &&
      evaluate(
        appliedPlatformVoucher,
        platformBaseTotal,
        platformBaseBySellerId,
      ).isEligible
        ? appliedPlatformVoucher
        : null;

    const evaluateRow = (voucher: Voucher): VoucherEvaluation => {
      const ownerSellerId = voucher.sellerId ?? null;
      if (ownerSellerId === null) {
        return evaluate(voucher, platformBaseTotal, platformBaseBySellerId);
      }
      const evaluation = evaluate(voucher, itemsTotal, subtotalBySellerId);
      if (!evaluation.isEligible || breakablePlatformVoucher === null) {
        return evaluation;
      }
      const swappedBaseBySellerId = buildRemainingBySellerId(
        subtotalBySellerId,
        new Map(appliedShopDiscountBySellerId).set(
          ownerSellerId,
          evaluation.discountAmount,
        ),
      );
      const platformAfterSwap = evaluate(
        breakablePlatformVoucher,
        sumMapValues(swappedBaseBySellerId),
        swappedBaseBySellerId,
      );
      if (platformAfterSwap.isEligible) {
        return evaluation;
      }
      return {
        isEligible: false,
        ineligibleReason: VOUCHER_INELIGIBLE_REASON.BREAKS_PLATFORM_VOUCHER,
        discountAmount: 0,
        applicableSubtotal: evaluation.applicableSubtotal,
        // The platform code's shortfall on its post-shop base, 0 when it is
        // a zero discount rather than a missed minimum that breaks it.
        amountToAdd: platformAfterSwap.amountToAdd,
      };
    };

    const vouchers = candidates.map((voucher): AvailableVoucher => {
      const evaluation = evaluateRow(voucher);
      return {
        code: voucher.code,
        description: voucher.description,
        discountType: voucher.discountType,
        discountValue: Number(voucher.discountValue ?? 0),
        minOrderAmount: Number(voucher.minOrderAmount ?? 0),
        maxDiscountAmount:
          voucher.maxDiscountAmount !== null
            ? Number(voucher.maxDiscountAmount)
            : null,
        sellerId: voucher.sellerId ?? null,
        scope: (voucher.sellerId ?? null) === null ? "platform" : "shop",
        isEligible: evaluation.isEligible,
        ineligibleReason: evaluation.ineligibleReason,
        discountAmount: evaluation.discountAmount,
        applicableSubtotal: evaluation.applicableSubtotal,
        amountToAdd: evaluation.amountToAdd,
      };
    });
    // Best offer first, then the "spend a bit more" ones — the order the
    // frontend renders them in.
    vouchers.sort((left, right) => {
      if (left.isEligible !== right.isEligible) {
        return left.isEligible ? -1 : 1;
      }
      if (left.isEligible) {
        return right.discountAmount - left.discountAmount;
      }
      return left.amountToAdd - right.amountToAdd;
    });
    return { itemsTotal, vouchers };
  }

  /** Goods subtotal per seller — the slice a shop voucher is priced against. */
  private buildSubtotalBySellerId(
    items: Array<{ price: number; quantity: number; sellerId: number }>,
  ): Map<number, number> {
    const subtotalBySellerId = new Map<number, number>();
    for (const item of items) {
      const sellerId = Number(item.sellerId);
      if (!Number.isFinite(sellerId)) {
        continue;
      }
      const current = subtotalBySellerId.get(sellerId) ?? 0;
      subtotalBySellerId.set(sellerId, current + item.price * item.quantity);
    }
    return subtotalBySellerId;
  }

  /**
   * The vouchers behind the codes already on the checkout, in the order they
   * were sent. Codes already among the candidates cost nothing; only the rest
   * are fetched, in one query. An unknown code is dropped — the list is a
   * hint, and `voucher/validate` owns the 404.
   */
  private async findAppliedVouchers(
    rawCodes: string[],
    candidates: Voucher[],
  ): Promise<Voucher[]> {
    const codes = [
      ...new Set(
        rawCodes
          .map((code) => this.normalizeVoucherCode(code))
          .filter((code) => code.length > 0),
      ),
    ];
    if (!codes.length) {
      return [];
    }
    const voucherByCode = new Map(
      candidates.map((voucher) => [voucher.code, voucher]),
    );
    const missingCodes = codes.filter((code) => !voucherByCode.has(code));
    if (missingCodes.length) {
      const fetchedVouchers = await this.voucherRepository.find({
        where: { code: In(missingCodes) },
      });
      for (const voucher of fetchedVouchers) {
        voucherByCode.set(voucher.code, voucher);
      }
    }
    return codes.flatMap((code) => {
      const voucher = voucherByCode.get(code);
      return voucher ? [voucher] : [];
    });
  }

  /**
   * How many times this buyer has already redeemed each of these vouchers, in
   * ONE grouped query — the per-voucher count would be an N+1 across the list.
   * Only vouchers that actually cap per user are asked about.
   */
  private async countRedemptionsByVoucher(
    userId: number,
    vouchers: Voucher[],
  ): Promise<Map<number, number>> {
    const cappedVoucherIds = vouchers
      .filter((voucher) => voucher.perUserLimit !== null)
      .map((voucher) => voucher.id);
    if (!cappedVoucherIds.length) {
      return new Map();
    }
    const rows = await this.voucherRedemptionRepository
      .createQueryBuilder("redemption")
      .select("redemption.voucherId", "voucherId")
      .addSelect("COUNT(*)", "redemptionCount")
      .where("redemption.userId = :userId", { userId })
      .andWhere("redemption.voucherId IN (:...cappedVoucherIds)", {
        cappedVoucherIds,
      })
      .groupBy("redemption.voucherId")
      .getRawMany<{ voucherId: number; redemptionCount: string }>();
    return new Map(
      rows.map((row) => [Number(row.voucherId), Number(row.redemptionCount)]),
    );
  }

  /**
   * Compute the VND discount for a voucher against a goods subtotal. Percentage
   * vouchers honour an optional cap; the result is always clamped to the
   * subtotal so the order total can never go negative.
   */
  private computeDiscount(voucher: Voucher, itemsTotal: number): number {
    const value = Number(voucher.discountValue ?? 0);
    let discount: number;
    if (voucher.discountType === VoucherDiscountType.PERCENT) {
      discount = (itemsTotal * value) / 100;
      const cap =
        voucher.maxDiscountAmount !== null
          ? Number(voucher.maxDiscountAmount)
          : null;
      if (cap !== null && discount > cap) {
        discount = cap;
      }
    } else {
      discount = value;
    }
    discount = Math.min(discount, itemsTotal);
    return Math.round(discount);
  }

  /**
   * Consume one redemption of the voucher inside the order-create transaction.
   * The conditional UPDATE makes the usage cap atomic: if the cap was hit by a
   * concurrent order between validation and here, zero rows change and we abort
   * (rolling the order back, which releases the reserved stock).
   */
  private async redeemVoucher(
    manager: EntityManager,
    voucher: Voucher,
    userId: number,
    orderId: number,
    discountAmount: number,
  ): Promise<void> {
    const result = await manager
      .createQueryBuilder()
      .update(Voucher)
      .set({ usedCount: () => "used_count + 1" })
      .where("id = :id", { id: voucher.id })
      .andWhere("(usage_limit IS NULL OR used_count < usage_limit)")
      .execute();
    if (!result.affected) {
      throw new ConflictException(
        VOUCHER_MESSAGE.JUST_FULLY_REDEEMED(voucher.code),
      );
    }
    // The UPDATE above holds the voucher row exclusively until commit, so every
    // concurrent redemption of this code is serialized from here on. That makes
    // this the only place the per-user limit can be counted honestly: the same
    // count in `validateVoucherForCheckout` is a check-then-act that two
    // requests from one buyer both pass (two tabs → two idempotency keys → two
    // orders on a one-per-user code). Throwing here rolls the increment back
    // with the order.
    //
    // It has to be a LOCKING read: under REPEATABLE READ a plain SELECT answers
    // from the snapshot this transaction took before the UPDATE, which does not
    // include the row the transaction we just queued behind has since
    // committed. `FOR UPDATE` reads the latest committed version instead. The
    // lock order (voucher row first, redemptions second) is the same in every
    // caller, so this cannot deadlock. Served by
    // idx_voucher_redemptions_voucher_user.
    if (voucher.perUserLimit !== null) {
      const redemptionsByUser = await manager.find(VoucherRedemption, {
        where: { voucherId: voucher.id, userId },
        select: { id: true },
        lock: { mode: "pessimistic_write" },
      });
      if (redemptionsByUser.length >= voucher.perUserLimit) {
        throw new BadRequestException(
          VOUCHER_MESSAGE.USER_LIMIT_REACHED(voucher.code),
        );
      }
    }
    await manager.save(
      manager.create(VoucherRedemption, {
        voucherId: voucher.id,
        userId,
        orderId,
        discountAmount: discountAmount.toFixed(2),
      }),
    );
  }

  /**
   * Admission gate in front of a capped voucher (VOUCHER-CONC-01).
   *
   * Returns true when a slot was taken and the caller therefore owes a
   * {@link releaseVoucherQuota} if the checkout does not commit. Uncapped
   * vouchers claim nothing. Throws 409 — the same status the DB-level loser
   * gets today — when the quota is already gone.
   *
   * Fails OPEN: if Redis is unreachable the checkout proceeds and the
   * conditional UPDATE in {@link redeemVoucher} still enforces the cap. This
   * counter is an optimization, never the source of truth, so a Redis outage
   * must cost throughput, not correctness.
   */
  private async claimVoucherQuota(voucher: Voucher): Promise<boolean> {
    if (voucher.usageLimit === null) {
      return false;
    }
    const remainingInSql = Math.max(voucher.usageLimit - voucher.usedCount, 0);
    try {
      const remaining = await this.cachedService.claimFromSeededQuota(
        `${VOUCHER_QUOTA_KEY_PREFIX}${voucher.id}`,
        remainingInSql,
        VOUCHER_QUOTA_TTL_SECONDS,
      );
      if (remaining < 0) {
        throw new ConflictException(
          VOUCHER_MESSAGE.JUST_FULLY_REDEEMED(voucher.code),
        );
      }
      return true;
    } catch (error: unknown) {
      if (error instanceof ConflictException) {
        throw error;
      }
      const message =
        error instanceof Error ? error.message : "unknown cache error";
      this.logger.warn(
        `Voucher quota gate unavailable for ${voucher.code} (${message}) — falling through to the database cap.`,
      );
      return false;
    }
  }

  /**
   * Hand a claimed slot back when the checkout it was covering failed. Best
   * effort: a lost refund only makes the mirror pessimistic (a few buyers get a
   * 409 on a code that still has room) until the TTL re-seeds it from SQL.
   */
  private async releaseVoucherQuota(voucherId: number): Promise<void> {
    try {
      await this.cachedService.releaseToSeededQuota(
        `${VOUCHER_QUOTA_KEY_PREFIX}${voucherId}`,
      );
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : "unknown cache error";
      this.logger.warn(
        `Could not return the quota slot of voucher ${voucherId} (${message}) — it self-heals when the counter expires.`,
      );
    }
  }

  /**
   * Resolve every code of one checkout into a priced plan (VOUCHER-SHOP-01
   * phase 2): at most one shop voucher per seller and at most one platform
   * voucher. Shop vouchers are priced first, each against its own seller's
   * slice. The platform voucher is then priced against what the buyer still
   * pays for goods after them — its `minOrderAmount` and percentage both see
   * that post-shop-voucher total — and split across the sellers pro rata to it.
   *
   * A repeated code collapses silently (a double tap is not a second voucher).
   * Every rejection is the same 400/404 a single code gets.
   */
  private async resolveCheckoutVouchers(
    userId: number,
    rawCodes: string[],
    subtotalBySellerId: Map<number, number>,
  ): Promise<CheckoutVoucherPlan> {
    const codes = [
      ...new Set(
        rawCodes
          .map((code) => this.normalizeVoucherCode(code))
          .filter((code) => code.length > 0),
      ),
    ];
    const plan: CheckoutVoucherPlan = {
      vouchers: [],
      shopVoucherBySellerId: new Map(),
      platformVoucher: null,
      platformShareBySellerId: new Map(),
      totalDiscount: 0,
    };
    if (!codes.length) {
      return plan;
    }

    // Scope first, in one query, so a stacking violation is reported before
    // any code is priced.
    const scopedVouchers = await this.voucherRepository.find({
      where: { code: In(codes) },
      select: { id: true, code: true, sellerId: true },
    });
    const ownerSellerIdByCode = new Map(
      scopedVouchers.map((voucher) => [voucher.code, voucher.sellerId ?? null]),
    );
    let platformCode: string | null = null;
    const shopCodes: string[] = [];
    const shopSellerIds = new Set<number>();
    for (const code of codes) {
      if (!ownerSellerIdByCode.has(code)) {
        throw new NotFoundException(
          VOUCHER_MESSAGE.NOT_FOUND_OR_INACTIVE(code),
        );
      }
      const ownerSellerId = ownerSellerIdByCode.get(code) ?? null;
      if (ownerSellerId === null) {
        if (platformCode !== null) {
          throw new BadRequestException(VOUCHER_MESSAGE.ONE_PLATFORM_VOUCHER);
        }
        platformCode = code;
        continue;
      }
      if (shopSellerIds.has(ownerSellerId)) {
        throw new BadRequestException(
          VOUCHER_MESSAGE.ONE_SHOP_VOUCHER_PER_SELLER(code),
        );
      }
      shopSellerIds.add(ownerSellerId);
      shopCodes.push(code);
    }

    const itemsTotal = sumMapValues(subtotalBySellerId);
    const checkoutVoucherByCode = new Map<string, CheckoutVoucher>();
    for (const code of shopCodes) {
      const shopVoucher = await this.validateVoucherForCheckout(
        userId,
        code,
        itemsTotal,
        subtotalBySellerId,
      );
      plan.shopVoucherBySellerId.set(
        Number(shopVoucher.voucher.sellerId),
        shopVoucher,
      );
      checkoutVoucherByCode.set(code, shopVoucher);
    }

    if (platformCode !== null) {
      const remainingBySellerId = buildRemainingBySellerId(
        subtotalBySellerId,
        new Map(
          [...plan.shopVoucherBySellerId].map(([sellerId, shopVoucher]) => [
            sellerId,
            shopVoucher.discountAmount,
          ]),
        ),
      );
      const platformVoucher = await this.validateVoucherForCheckout(
        userId,
        platformCode,
        sumMapValues(remainingBySellerId),
        remainingBySellerId,
      );
      plan.platformVoucher = platformVoucher;
      plan.platformShareBySellerId = apportionByWeight(
        platformVoucher.discountAmount,
        remainingBySellerId,
      );
      checkoutVoucherByCode.set(platformCode, platformVoucher);
    }

    plan.vouchers = codes
      .map((code) => checkoutVoucherByCode.get(code))
      .filter(
        (checkoutVoucher): checkoutVoucher is CheckoutVoucher =>
          checkoutVoucher !== undefined,
      );
    plan.totalDiscount = plan.vouchers.reduce(
      (sum, checkoutVoucher) => sum + checkoutVoucher.discountAmount,
      0,
    );
    return plan;
  }

  /**
   * The voucher columns of one seller's order: its shop voucher plus its share
   * of the platform voucher. `voucherCode` holds whichever code applies — the
   * shop one when both do, with the platform one then in `platformVoucherCode`.
   */
  private buildOrderVoucherFields(
    plan: CheckoutVoucherPlan,
    sellerId: number,
  ): Pick<Order, "voucherCode" | "platformVoucherCode" | "discountAmount"> {
    const shopVoucher = plan.shopVoucherBySellerId.get(sellerId) ?? null;
    const platformShare = plan.platformShareBySellerId.get(sellerId) ?? 0;
    const platformCode =
      plan.platformVoucher && platformShare > 0
        ? plan.platformVoucher.voucher.code
        : null;
    if (!shopVoucher && platformCode === null) {
      return {
        voucherCode: null,
        platformVoucherCode: null,
        discountAmount: null,
      };
    }
    return {
      voucherCode: shopVoucher ? shopVoucher.voucher.code : platformCode,
      platformVoucherCode: shopVoucher ? platformCode : null,
      discountAmount: (shopVoucher?.discountAmount ?? 0) + platformShare,
    };
  }

  /** The plan's vouchers in id order — the one lock order every checkout uses. */
  private sortCheckoutVouchersById(
    plan: CheckoutVoucherPlan,
  ): CheckoutVoucher[] {
    return [...plan.vouchers].sort(
      (left, right) => left.voucher.id - right.voucher.id,
    );
  }

  /**
   * {@link claimVoucherQuota} for every code of the checkout. Returns the ids
   * that took a slot; if one code is out of quota, the slots already taken are
   * handed back before the 409 propagates.
   */
  private async claimCheckoutVoucherQuotas(
    plan: CheckoutVoucherPlan,
  ): Promise<number[]> {
    const claimedVoucherIds: number[] = [];
    try {
      for (const { voucher } of this.sortCheckoutVouchersById(plan)) {
        if (await this.claimVoucherQuota(voucher)) {
          claimedVoucherIds.push(voucher.id);
        }
      }
    } catch (error) {
      await this.releaseVoucherQuotas(claimedVoucherIds);
      throw error;
    }
    return claimedVoucherIds;
  }

  private async releaseVoucherQuotas(voucherIds: number[]): Promise<void> {
    for (const voucherId of voucherIds) {
      await this.releaseVoucherQuota(voucherId);
    }
  }

  /**
   * Redeem every code of the checkout ONCE, inside its create transaction. A
   * shop voucher is recorded against its seller's order; the platform voucher,
   * for its full discount, against the lowest-id order that carries a share of
   * it — {@link releaseVoucherRedemption} moves it to a live sibling if that
   * order is later canceled. Vouchers are taken in id order so two checkouts
   * sharing codes always lock the voucher rows in the same order.
   */
  private async redeemCheckoutVouchers(
    manager: EntityManager,
    plan: CheckoutVoucherPlan,
    userId: number,
    orderBySellerId: Map<number, Order>,
  ): Promise<void> {
    const platformAnchorOrderIds = [...plan.platformShareBySellerId]
      .filter(([, share]) => share > 0)
      .map(([sellerId]) => orderBySellerId.get(sellerId)?.id)
      .filter((orderId): orderId is number => orderId !== undefined);
    const platformAnchorOrderId = platformAnchorOrderIds.length
      ? Math.min(...platformAnchorOrderIds)
      : undefined;
    for (const { voucher, discountAmount } of this.sortCheckoutVouchersById(
      plan,
    )) {
      const ownerSellerId = voucher.sellerId ?? null;
      const orderId =
        ownerSellerId === null
          ? platformAnchorOrderId
          : orderBySellerId.get(ownerSellerId)?.id;
      if (orderId === undefined) {
        throw new InternalServerErrorException(
          `Voucher ${voucher.code} has no order to be redeemed against`,
        );
      }
      await this.redeemVoucher(
        manager,
        voucher,
        userId,
        orderId,
        discountAmount,
      );
    }
  }

  /**
   * Give a canceled order's voucher redemptions back (VOUCHER-CANCEL-01).
   *
   * Until now only a checkout that failed mid-flight returned its slot, so the
   * `voucher_redemptions` row and `used_count` outlived every cancellation: a
   * buyer who placed and canceled twice on a `perUserLimit: 2` code was locked
   * out of that code forever, and each canceled order permanently burned one of
   * `usage_limit`. A canceled order was never fulfilled, so neither counter
   * should keep counting it.
   *
   * VOUCHER-SHOP-01 phase 2: an order can hold two redemptions (its shop
   * voucher and the checkout's platform voucher). The platform one belongs to
   * the whole multi-shop checkout, so while another sub-order that shares it is
   * still live it MOVES to that sibling instead of being returned — the buyer
   * keeps the discount on the live orders, so the code stays used. Every
   * sub-order of the checkout is row-locked in id order first: a sibling cannot
   * be canceled between "it is live" and "the redemption now points at it", and
   * two sibling cancels always queue in the same order.
   *
   * The DELETE is the concurrency guard. Two racing cancels can both read the
   * row, but the second one's delete reports `affected: 0` once the first
   * commits, so `used_count` cannot be decremented twice for one order — and a
   * re-cancel of an already-canceled order is a no-op for the same reason.
   *
   * Non-fatal: a cancel must not fail because the voucher bookkeeping did. The
   * worst case is a counter that stays high, which is exactly the pessimistic
   * state VOUCHER-CONC-01 already tolerates.
   */
  private async releaseVoucherRedemption(order: Order): Promise<void> {
    if (!order.voucherCode) {
      return;
    }
    try {
      const releasedVoucherIds = await this.orderRepository.manager.transaction(
        async (manager): Promise<number[]> => {
          const liveSiblings = order.checkoutId
            ? (
                await manager.find(Order, {
                  where: { checkoutId: order.checkoutId },
                  select: {
                    id: true,
                    status: true,
                    voucherCode: true,
                    platformVoucherCode: true,
                  },
                  order: { id: "ASC" },
                  lock: { mode: "pessimistic_write" },
                })
              ).filter(
                (sibling) =>
                  sibling.id !== order.id &&
                  sibling.status !== OrderStatus.CANCELED,
              )
            : [];
          const redemptions = await manager.find(VoucherRedemption, {
            where: { orderId: order.id },
          });
          if (!redemptions.length) {
            return [];
          }
          const vouchers = await manager.find(Voucher, {
            where: { id: In(redemptions.map((row) => row.voucherId)) },
            select: { id: true, code: true, sellerId: true },
          });
          const voucherById = new Map(
            vouchers.map((voucher) => [voucher.id, voucher]),
          );

          const released: number[] = [];
          for (const redemption of redemptions) {
            const voucher = voucherById.get(redemption.voucherId);
            const heir =
              voucher && (voucher.sellerId ?? null) === null
                ? liveSiblings.find(
                    (sibling) =>
                      sibling.voucherCode === voucher.code ||
                      sibling.platformVoucherCode === voucher.code,
                  )
                : undefined;
            if (voucher && heir) {
              const moved = await manager.update(
                VoucherRedemption,
                { id: redemption.id, orderId: order.id },
                { orderId: heir.id },
              );
              if (moved.affected) {
                this.logger.log(
                  `[ORDERS] Platform voucher ${voucher.code} redemption moved from canceled order ${order.id} to order ${heir.id}`,
                );
              }
              continue;
            }
            const deleted = await manager.delete(VoucherRedemption, {
              id: redemption.id,
            });
            if (!deleted.affected) {
              continue;
            }
            // GREATEST floors the counter at 0 so a manual DB fixup that
            // already decremented cannot drive used_count negative and make the
            // voucher look like it has more room than usage_limit allows.
            await manager
              .createQueryBuilder()
              .update(Voucher)
              .set({ usedCount: () => "GREATEST(used_count - 1, 0)" })
              .where("id = :id", { id: redemption.voucherId })
              .execute();
            released.push(redemption.voucherId);
          }
          return released;
        },
      );
      if (!releasedVoucherIds.length) {
        return;
      }
      await this.releaseVoucherQuotas(releasedVoucherIds);
      this.logger.log(
        `[ORDERS] ${releasedVoucherIds.length} voucher redemption(s) returned by canceled order ${order.id}`,
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "unknown error";
      this.logger.error(
        `[ORDERS] Could not return the voucher redemption(s) of canceled order ${order.id}: ${message}`,
      );
    }
  }

  /**
   * Buyer-facing preview: price every code against the basket exactly as
   * order create will, without consuming a redemption. Items carry their
   * `sellerId`, so a shop voucher is priced against its own shop's slice even
   * in a multi-shop basket.
   */
  async previewVoucher(
    userId: number,
    codes: string[],
    items: Array<{ price: number; quantity: number; sellerId: number }>,
  ): Promise<VoucherPreview> {
    const itemsTotal = items.reduce(
      (sum, item) => sum + item.price * item.quantity,
      0,
    );
    const plan = await this.resolveCheckoutVouchers(
      userId,
      codes,
      this.buildSubtotalBySellerId(items),
    );
    const [firstVoucher] = plan.vouchers;
    if (!firstVoucher) {
      throw new BadRequestException(VOUCHER_MESSAGE.CODE_REQUIRED);
    }
    return {
      code: firstVoucher.voucher.code,
      discountType: firstVoucher.voucher.discountType,
      discountAmount: plan.totalDiscount,
      itemsTotal,
      finalItemsTotal: itemsTotal - plan.totalDiscount,
      vouchers: plan.vouchers.map(({ voucher, discountAmount }) => ({
        code: voucher.code,
        scope: (voucher.sellerId ?? null) === null ? "platform" : "shop",
        sellerId: voucher.sellerId ?? null,
        discountType: voucher.discountType,
        discountAmount,
      })),
    };
  }
  async createVoucher(input: {
    code: string;
    description?: string | null;
    discountType: VoucherDiscountType;
    discountValue: number;
    minOrderAmount?: number;
    maxDiscountAmount?: number | null;
    usageLimit?: number | null;
    perUserLimit?: number | null;
    startsAt?: string | null;
    expiresAt?: string | null;
    isActive?: boolean;
    sellerId?: number | null;
  }): Promise<Voucher> {
    const code = this.normalizeVoucherCode(input.code);
    const existing = await this.voucherRepository.findOne({ where: { code } });
    if (existing) {
      throw new ConflictException(VOUCHER_MESSAGE.ALREADY_EXISTS(code));
    }
    if (
      input.discountType === VoucherDiscountType.PERCENT &&
      (input.discountValue <= 0 || input.discountValue > 100)
    ) {
      throw new BadRequestException(VOUCHER_MESSAGE.PERCENT_VALUE_INVALID);
    }
    if (input.discountType === VoucherDiscountType.FIXED) {
      if (input.discountValue <= 0) {
        throw new BadRequestException(VOUCHER_MESSAGE.FIXED_VALUE_INVALID);
      }
      // VOUCHER-GUARD-01: the two numbers were only ever validated in
      // isolation, so `fixed 500000, minOrderAmount 0` was creatable — and
      // `computeDiscount`'s clamp then zeroes the goods cost of EVERY basket
      // (the buyer still pays shipping, nothing crashes, the shop just gives
      // the goods away). Requiring the threshold to sit above the voucher's
      // own value covers the no-minimum case with the same rule.
      const minOrderAmount = input.minOrderAmount ?? 0;
      if (input.discountValue >= minOrderAmount) {
        throw new BadRequestException(
          VOUCHER_MESSAGE.FIXED_VALUE_EXCEEDS_MIN_ORDER(
            input.discountValue,
            minOrderAmount,
          ),
        );
      }
    }
    const voucher = this.voucherRepository.create({
      code,
      sellerId: input.sellerId ?? null,
      description: input.description ?? null,
      discountType: input.discountType,
      discountValue: input.discountValue.toFixed(2),
      minOrderAmount: (input.minOrderAmount ?? 0).toFixed(2),
      maxDiscountAmount:
        input.maxDiscountAmount != null
          ? input.maxDiscountAmount.toFixed(2)
          : null,
      usageLimit: input.usageLimit ?? null,
      perUserLimit: input.perUserLimit ?? null,
      startsAt: input.startsAt ? new Date(input.startsAt) : null,
      expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
      isActive: input.isActive ?? true,
    });
    try {
      return await this.voucherRepository.save(voucher);
    } catch (error: unknown) {
      // The `existing` lookup above is a check-then-act; uq_vouchers_code is
      // what actually stops two admins creating the same code at once. Map its
      // collision to the same 409 the lookup would have produced instead of
      // leaking a driver error as a 500.
      if (
        error instanceof QueryFailedError &&
        (error.driverError as { code?: string })?.code === "ER_DUP_ENTRY"
      ) {
        throw new ConflictException(VOUCHER_MESSAGE.ALREADY_EXISTS(code));
      }
      throw error;
    }
  }

  /**
   * Admin lists every voucher; a shop passes its own id and sees only the
   * vouchers it issued (never the platform ones, never another shop's).
   */
  async listVouchers(
    page: number,
    limit: number,
    sellerId?: number | null,
    q?: string,
  ): Promise<PaginatedResponse<Voucher>> {
    // LIST-SEARCH-01: `q` is a contains-match on the voucher code.
    const codePattern = toContainsLikePattern(q);
    const [data, total] = await this.voucherRepository.findAndCount({
      where: {
        ...(sellerId != null ? { sellerId } : {}),
        ...(codePattern ? { code: Like(codePattern) } : {}),
      },
      order: { createdAt: "DESC" },
      skip: (page - 1) * limit,
      take: limit,
    });
    return PaginatedResponse.of(data, total, page, limit);
  }

  /**
   * VOUCHER-EDIT-01: partial edit of an existing voucher, shared by the admin
   * route and the shop route (`sellerId` set = ownership check, exactly like
   * {@link deactivateVoucher}).
   *
   * `code`, `discountType` and `discountValue` are deliberately NOT in the
   * input: they define what the voucher IS, and an order already priced against
   * them cannot be re-priced. Everything else is editable, under two guards —
   * the MERGED state must still satisfy VOUCHER-GUARD-01, and once the voucher
   * has been redeemed it may only be loosened.
   *
   * `null` clears a nullable field (uncapped / unlimited / no window / no
   * description); `undefined` leaves it alone.
   */
  async updateVoucher(
    id: number,
    input: {
      description?: string | null;
      minOrderAmount?: number;
      maxDiscountAmount?: number | null;
      usageLimit?: number | null;
      perUserLimit?: number | null;
      startsAt?: string | null;
      expiresAt?: string | null;
      isActive?: boolean;
    },
    sellerId?: number | null,
  ): Promise<Voucher> {
    const voucher = await this.voucherRepository.findOne({ where: { id } });
    if (!voucher) {
      throw new NotFoundException(VOUCHER_MESSAGE.NOT_FOUND_BY_ID(id));
    }
    if (sellerId != null && voucher.sellerId !== sellerId) {
      throw new ForbiddenException(VOUCHER_MESSAGE.NOT_OWNED_BY_SELLER);
    }

    const hasBeenRedeemed = voucher.usedCount > 0;

    if (input.minOrderAmount !== undefined) {
      if (
        hasBeenRedeemed &&
        input.minOrderAmount > Number(voucher.minOrderAmount)
      ) {
        throw new BadRequestException(
          VOUCHER_MESSAGE.CANNOT_TIGHTEN_AFTER_USE("minOrderAmount"),
        );
      }
      // VOUCHER-GUARD-01 re-checked against the merged state: lowering the
      // threshold of an existing FIXED voucher re-opens the exact footgun
      // `createVoucher` closes at creation time.
      const discountValue = Number(voucher.discountValue);
      if (
        voucher.discountType === VoucherDiscountType.FIXED &&
        discountValue >= input.minOrderAmount
      ) {
        throw new BadRequestException(
          VOUCHER_MESSAGE.FIXED_VALUE_EXCEEDS_MIN_ORDER(
            discountValue,
            input.minOrderAmount,
          ),
        );
      }
      voucher.minOrderAmount = input.minOrderAmount.toFixed(2);
    }

    if (input.maxDiscountAmount !== undefined) {
      const currentCap =
        voucher.maxDiscountAmount != null
          ? Number(voucher.maxDiscountAmount)
          : null;
      if (
        hasBeenRedeemed &&
        isStricterCap(currentCap, input.maxDiscountAmount)
      ) {
        throw new BadRequestException(
          VOUCHER_MESSAGE.CANNOT_TIGHTEN_AFTER_USE("maxDiscountAmount"),
        );
      }
      voucher.maxDiscountAmount =
        input.maxDiscountAmount != null
          ? input.maxDiscountAmount.toFixed(2)
          : null;
    }

    const isUsageLimitChanged =
      input.usageLimit !== undefined && input.usageLimit !== voucher.usageLimit;
    if (input.usageLimit !== undefined) {
      // Independent of redemptions: a cap below what has already been handed
      // out would make `used_count > usage_limit` and is simply incoherent.
      if (input.usageLimit != null && input.usageLimit < voucher.usedCount) {
        throw new BadRequestException(
          VOUCHER_MESSAGE.USAGE_LIMIT_BELOW_USED(
            input.usageLimit,
            voucher.usedCount,
          ),
        );
      }
      if (
        hasBeenRedeemed &&
        isStricterCap(voucher.usageLimit, input.usageLimit)
      ) {
        throw new BadRequestException(
          VOUCHER_MESSAGE.CANNOT_TIGHTEN_AFTER_USE("usageLimit"),
        );
      }
      voucher.usageLimit = input.usageLimit;
    }

    if (input.perUserLimit !== undefined) {
      if (
        hasBeenRedeemed &&
        isStricterCap(voucher.perUserLimit, input.perUserLimit)
      ) {
        throw new BadRequestException(
          VOUCHER_MESSAGE.CANNOT_TIGHTEN_AFTER_USE("perUserLimit"),
        );
      }
      voucher.perUserLimit = input.perUserLimit;
    }

    if (input.description !== undefined) {
      voucher.description = input.description ?? null;
    }
    if (input.startsAt !== undefined) {
      voucher.startsAt = input.startsAt ? new Date(input.startsAt) : null;
    }
    if (input.expiresAt !== undefined) {
      voucher.expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
    }
    if (input.isActive !== undefined) {
      voucher.isActive = input.isActive;
    }

    const saved = await this.voucherRepository.save(voucher);

    if (isUsageLimitChanged) {
      // The Redis quota mirror (VOUCHER-CONC-01) caches `usage_limit -
      // used_count`. Dropping the key makes the next claim re-seed from SQL
      // immediately instead of enforcing the old cap for up to its TTL.
      try {
        await this.cachedService.del(`${VOUCHER_QUOTA_KEY_PREFIX}${saved.id}`);
      } catch (error: unknown) {
        const message =
          error instanceof Error ? error.message : "unknown cache error";
        this.logger.warn(
          `Could not drop the quota mirror of voucher ${saved.code} (${message}) — it self-heals when the counter expires.`,
        );
      }
    }

    return saved;
  }

  /**
   * `sellerId` is the owner check for the shop-facing route: a shop may only
   * deactivate its own voucher. Admin passes nothing and may deactivate any.
   */
  async deactivateVoucher(
    id: number,
    sellerId?: number | null,
  ): Promise<Voucher> {
    const voucher = await this.voucherRepository.findOne({ where: { id } });
    if (!voucher) {
      throw new NotFoundException(VOUCHER_MESSAGE.NOT_FOUND_BY_ID(id));
    }
    if (sellerId != null && voucher.sellerId !== sellerId) {
      throw new ForbiddenException(VOUCHER_MESSAGE.NOT_OWNED_BY_SELLER);
    }
    voucher.isActive = false;
    return this.voucherRepository.save(voucher);
  }

  async placeMultiSellerOrder(
    userId: number,
    paymentMethod: PaymentMethod,
    shippingAddress: string,
    items: Array<{
      productId: number;
      productPublicId?: string | null;
      productName: string;
      quantity: number;
      price: number;
      sellerId: number;
      skuId?: number | null;
      tierIdx?: number[];
      weight?: number;
      productImage?: string | null;
      skuLabel?: string | null;
    }>,
    voucherCodes: string[] = [],
    ghnAddress?: GhnResolvedAddress,
  ): Promise<Order[]> {
    // Check stock in inventory for all items before creating any order
    await this.assertStockAvailable(items);

    type SellerItem = (typeof items)[number];
    const grouped = items.reduce<Map<number, SellerItem[]>>((acc, item) => {
      const bucket = acc.get(item.sellerId) ?? [];
      bucket.push(item);
      acc.set(item.sellerId, bucket);
      return acc;
    }, new Map());
    const sellerIds = [...grouped.keys()];

    // VOUCHER-SHOP-01 phase 2: price every code against the per-shop slices
    // before any GHN call or reservation, so a bad code costs nothing. One
    // redemption per code per checkout; the platform discount is split across
    // the sub-orders and `checkoutId` ties them together for the cancel path.
    const voucherPlan = await this.resolveCheckoutVouchers(
      userId,
      voucherCodes,
      this.buildSubtotalBySellerId(items),
    );
    const claimedVoucherIds =
      await this.claimCheckoutVoucherQuotas(voucherPlan);
    const checkoutId = randomUUID();

    // Each seller group ships separately → one GHN fee per child order.
    // Computed before the transaction so external HTTP calls never hold a DB lock.
    // A GHN refusal is a 400 (GHN-CREATE-01), and the quota slots above are
    // already taken, so they are handed back before it propagates.
    const shippingFeeBySeller = new Map<number, number>();
    try {
      for (const sellerId of sellerIds) {
        const sellerItems = grouped.get(sellerId) ?? [];
        const sellerItemsTotal = sellerItems.reduce(
          (sum, item) => sum + item.price * item.quantity,
          0,
        );
        const fee = await this.getShippingFeeOrZero(
          shippingAddress,
          paymentMethod === PaymentMethod.COD ? sellerItemsTotal : 0,
          sellerItems,
          ghnAddress,
        );
        shippingFeeBySeller.set(sellerId, fee);
      }
    } catch (error) {
      await this.releaseVoucherQuotas(claimedVoucherIds);
      throw error;
    }

    const reservationKeyBySeller = new Map(
      sellerIds.map((sellerId) => [sellerId, randomUUID()]),
    );
    const reservedSellerIds: number[] = [];
    try {
      for (const sellerId of sellerIds) {
        await this.reserveOrderItems(
          grouped.get(sellerId) ?? [],
          reservationKeyBySeller.get(sellerId) as string,
        );
        reservedSellerIds.push(sellerId);
      }
    } catch (error) {
      for (const sellerId of reservedSellerIds.reverse()) {
        await this.releaseReservedItems(
          grouped.get(sellerId) ?? [],
          reservationKeyBySeller.get(sellerId) as string,
        );
      }
      await this.releaseVoucherQuotas(claimedVoucherIds);
      throw error;
    }

    const createdOrders: Order[] = [];
    const outboxRowByOrderId = new Map<number, OrderOutbox>();

    try {
      await this.orderRepository.manager.transaction(async (manager) => {
        const orderBySellerId = new Map<number, Order>();
        for (const sellerId of sellerIds) {
          const sellerItems = grouped.get(sellerId) ?? [];
          const shippingFee = shippingFeeBySeller.get(sellerId) ?? 0;
          const voucherFields = this.buildOrderVoucherFields(
            voucherPlan,
            sellerId,
          );
          // Discount applies to goods only, never to shipping.
          const total =
            sellerItems.reduce(
              (sum, item) => sum + item.price * item.quantity,
              0,
            ) -
            (voucherFields.discountAmount ?? 0) +
            shippingFee;

          const order = await manager.save(
            manager.create(Order, {
              publicId: generatePublicId(PUBLIC_ID_PREFIXES.ORDER),
              userId,
              sellerId,
              total,
              paymentMethod,
              shippingAddress,
              shippingFee,
              codAmount: paymentMethod === PaymentMethod.COD ? total : null,
              reservationKey: reservationKeyBySeller.get(sellerId),
              toDistrictId: ghnAddress?.districtId ?? null,
              toWardCode: ghnAddress?.wardCode ?? null,
              checkoutId,
              ...voucherFields,
            }),
          );
          orderBySellerId.set(sellerId, order);

          const orderItems = sellerItems.map((item) =>
            manager.create(OrderItem, {
              orderId: order.id,
              productId: item.productId,
              productPublicId: item.productPublicId ?? null,
              productName: item.productName,
              quantity: item.quantity,
              price: item.price,
              sellerId,
              skuId: item.skuId ?? null,
              skuTierIdx: Array.isArray(item.tierIdx)
                ? JSON.stringify(item.tierIdx)
                : null,
              skuLabel: item.skuLabel ?? null,
              weight: item.weight ?? null,
              productImage: item.productImage ?? null,
            }),
          );
          await manager.save(OrderItem, orderItems);

          order.items = orderItems;
          // RESIL-02: same durability as the single-seller path — previously
          // this leg only warned on a broker outage, for EVERY payment method.
          outboxRowByOrderId.set(
            order.id,
            await this.enqueueOrderCreatedEvent(manager, order, {
              isMultiSellerCheckout: true,
            }),
          );
          createdOrders.push(order);
        }
        // VOUCHER-CONC-01: redeem LAST, after every sub-order row exists.
        await this.redeemCheckoutVouchers(
          manager,
          voucherPlan,
          userId,
          orderBySellerId,
        );
      });
    } catch (error) {
      for (const sellerId of sellerIds) {
        await this.releaseReservedItems(
          grouped.get(sellerId) ?? [],
          reservationKeyBySeller.get(sellerId) as string,
        );
      }
      await this.releaseVoucherQuotas(claimedVoucherIds);
      throw error;
    }

    // Emit ORDER_CREATED_EVENT per sub-order after transaction commits. A
    // failure here is no longer terminal: the row stays in the outbox and the
    // poller delivers it.
    for (const order of createdOrders) {
      const outboxRow = outboxRowByOrderId.get(order.id);
      if (outboxRow) {
        await this.tryPublishOutboxRow(outboxRow);
      }

      if (paymentMethod === PaymentMethod.COD) {
        try {
          await this.createAndPersistWaybill(order);
        } catch (err) {
          this.logger.error(
            `[ORDERS] GHN createShippingOrder failed for order ${order.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    return createdOrders;
  }

  /**
   * SWEEP-1002-03 — the stock pre-check runs every item in parallel. It is a
   * read with no side effect, so ordering buys nothing; serially it cost one
   * round trip per item (20 on a max-size cart) before the reserve pass even
   * started. The first unavailable item IN CART ORDER is reported, so the
   * error a caller sees does not depend on which reply lands first. Reserve
   * stays sequential: its compensation walks the items reserved so far.
   */
  private async assertStockAvailable(
    items: StockReservationItem[],
  ): Promise<void> {
    const stockChecks = await Promise.all(
      items.map((item) =>
        firstValueFrom(
          this.inventoryClient
            .send<{
              available: boolean;
              availableStock: number;
            }>(INVENTORY_MESSAGE_PATTERNS.INVENTORY_CHECK_STOCK, {
              productId: item.productId,
              quantity: item.quantity,
              skuId: item.skuId ?? undefined,
            })
            .pipe(timeout(TCP_TIMEOUT_MS.READ)),
        ),
      ),
    );
    const shortIndex = stockChecks.findIndex((check) => !check.available);
    if (shortIndex === -1) {
      return;
    }
    const shortItem = items[shortIndex];
    throw new BadRequestException(
      ORDER_MESSAGE.INSUFFICIENT_STOCK(
        shortItem.productId,
        shortItem.quantity,
        stockChecks[shortIndex].availableStock,
      ),
    );
  }

  /**
   * SWEEP-1002-05: one all-or-nothing call for the whole seller cart. It used
   * to be one reserve per line (~0.7s each at the prod app→Aiven RTT), and a
   * 20-line cart outran the gateway's 10s WRITE budget.
   *
   * A rejected batch held nothing, so it needs no compensation. A LOST reply
   * (timeout, transport) might have committed, so every line is released under
   * the key — a release of a hold that never landed is a harmless false.
   */
  private async reserveOrderItems(
    items: StockReservationItem[],
    reservationKey: string,
  ): Promise<void> {
    let reply: ReserveStockManyResult;
    try {
      reply = await firstValueFrom(
        this.inventoryClient
          .send<ReserveStockManyResult>(
            INVENTORY_MESSAGE_PATTERNS.INVENTORY_RESERVE_STOCK_MANY,
            {
              items: items.map((item) => ({
                productId: item.productId,
                quantity: item.quantity,
                skuId: item.skuId ?? undefined,
              })),
              reservationKey,
            },
          )
          .pipe(timeout(TCP_TIMEOUT_MS.WRITE)),
      );
    } catch (error) {
      await this.releaseReservedItems(items, reservationKey);
      throw error;
    }
    if (!reply.isReserved) {
      throw new BadRequestException(
        ORDER_MESSAGE.RESERVE_STOCK_FAILED(
          reply.failedProductId ?? items[0].productId,
        ),
      );
    }
  }

  private buildOrderCreatedEnvelope(
    order: Order,
    extraData: Record<string, unknown> = {},
  ): string {
    return JSON.stringify({
      pattern: EVENT.ORDER_CREATED_EVENT,
      data: {
        ...order,
        paymentMethod: order.paymentMethod,
        ...extraData,
      },
    });
  }

  /**
   * Record the event in the outbox using the CALLER's transaction manager, so
   * the order and the event it owes commit together (RESIL-02). Returns the
   * saved row so the post-commit publish can mark it delivered.
   */
  private async enqueueOrderCreatedEvent(
    manager: EntityManager,
    order: Order,
    extraData: Record<string, unknown> = {},
  ): Promise<OrderOutbox> {
    return manager.save(
      manager.create(OrderOutbox, {
        eventName: EVENT.ORDER_CREATED_EVENT,
        exchange: EXCHANGE.ORDERS_EXCHANGE,
        orderId: order.id,
        payload: this.buildOrderCreatedEnvelope(order, extraData),
      }),
    );
  }

  /**
   * The injected channel is the self-healing proxy from
   * `RmqModule.registerDirectPublisher()`: while the broker is down it keeps
   * answering `publish()` with a no-op that returns `false`, and every other
   * property with `undefined`. So `connection` is the only honest liveness
   * signal — without checking it, an outage would mark every outbox row
   * published and lose exactly the events this table exists to protect.
   *
   * Every publish site in this service goes through it (OUTBOX-SCOPE-01): the
   * non-outbox events are still best-effort, but an outage now produces a
   * warn naming the dropped event instead of a silent no-op.
   */
  private isFanoutChannelLive(): boolean {
    return isRmqPublisherLive(this.fanoutChannel);
  }

  /**
   * Publish an outbox row and mark it delivered. Throws if the broker is
   * unavailable — the row then stays pending for `drainOrderOutbox()`.
   */
  private async publishOutboxRow(
    id: number,
    exchange: string,
    eventName: string,
    payload: string,
  ): Promise<void> {
    if (!this.fanoutChannel || !this.isFanoutChannelLive()) {
      throw new ServiceUnavailableException(
        ORDER_MESSAGE.RMQ_PUBLISHER_UNAVAILABLE,
      );
    }
    const isWritten = this.fanoutChannel.publish(
      exchange,
      eventName,
      Buffer.from(payload),
    );
    if (!isWritten) {
      // The channel is live, so this is amqplib back-pressure only: the frame
      // is buffered and still goes out. Retrying would duplicate the event.
      this.logger.warn(
        `[ORDERS] ${eventName} for order ${id} buffered by amqplib back-pressure`,
      );
    }
    await this.outboxRepository.update(id, {
      publishedAt: new Date(),
      lastError: null,
    });
  }

  /**
   * Best-effort immediate delivery. A failure is NOT fatal: the row is still
   * in the outbox, so the poller will deliver it. Returns whether it went out,
   * because the single-seller online-payment path has to react synchronously.
   */
  private async tryPublishOutboxRow(row: OrderOutbox): Promise<boolean> {
    try {
      await this.publishOutboxRow(
        row.id,
        row.exchange,
        row.eventName,
        row.payload,
      );
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.outboxRepository.update(row.id, {
        attempts: 1,
        lastError: message.slice(0, 500),
      });
      this.logger.warn(
        `[ORDERS] ${row.eventName} not published inline for order ${row.orderId} — left in the outbox for the poller: ${message}`,
      );
      return false;
    }
  }

  /**
   * Drop an owed event whose order is being canceled in the same breath, so the
   * poller cannot resurrect `order_created` for an order that no longer exists
   * as far as the buyer is concerned.
   */
  private async discardOutboxRow(id: number): Promise<void> {
    try {
      await this.outboxRepository.delete(id);
    } catch (error) {
      this.logger.error(
        `[ORDERS] Failed to discard outbox row ${id}: ${String(error)}`,
      );
    }
  }

  /**
   * Drain whatever the inline publish could not deliver. Runs on every orders
   * instance; consumers are idempotent by `orderId`/`reservationKey`, so a
   * double delivery after a crash between publish and mark is harmless — a
   * lost event is not, which is the failure this exists to prevent.
   */
  @Cron(CronExpression.EVERY_30_SECONDS)
  async drainOrderOutbox(): Promise<void> {
    if (!this.isFanoutChannelLive()) return;
    const pending = await this.outboxRepository.find({
      where: { publishedAt: IsNull() },
      order: { id: "ASC" },
      take: ORDER_OUTBOX_BATCH_SIZE,
    });
    if (pending.length === 0) return;

    for (const row of pending) {
      try {
        await this.publishOutboxRow(
          row.id,
          row.exchange,
          row.eventName,
          row.payload,
        );
        this.logger.log(
          `[ORDERS] Outbox delivered ${row.eventName} for order ${row.orderId} after ${row.attempts} failed attempt(s)`,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await this.outboxRepository.update(row.id, {
          attempts: row.attempts + 1,
          lastError: message.slice(0, 500),
        });
        this.logger.error(
          `[ORDERS] Outbox delivery failed for ${row.eventName} order ${row.orderId} (attempt ${row.attempts + 1}): ${message}`,
        );
        // The broker is down for this whole tick — stop hammering it.
        return;
      }
    }
  }

  /**
   * Keep the table from growing forever. Delivered rows are only kept as a
   * short audit trail; anything still pending is never touched.
   */
  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async pruneOrderOutbox(): Promise<void> {
    const cutoff = new Date(
      Date.now() - ORDER_OUTBOX_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    );
    const result = await this.outboxRepository.delete({
      publishedAt: LessThan(cutoff),
    });
    if (result.affected) {
      this.logger.log(
        `[ORDERS] Pruned ${result.affected} delivered outbox row(s) older than ${ORDER_OUTBOX_RETENTION_DAYS}d`,
      );
    }
  }

  private async cancelOrderAfterPaymentInitializationFailure(
    order: Order,
  ): Promise<void> {
    const fromStatus = order.status ?? null;
    await this.orderRepository.update(order.id, {
      status: OrderStatus.CANCELED,
    });
    order.status = OrderStatus.CANCELED;
    await this.recordStatusTransition(
      order.id,
      fromStatus,
      OrderStatus.CANCELED,
    );
    // The order and its redemption were already committed before the payment
    // leg failed, so the slot has to be handed back here — the pre-commit
    // release in createOrder never runs for this path. It runs BEFORE the stock
    // release, whose throw would otherwise skip it (SWEEP-1005-01).
    await this.releaseVoucherRedemption(order);
    await this.releaseReservedItems(
      order.items ?? [],
      order.reservationKey,
      true,
    );
  }

  /**
   * Credit an approved return's units back to available stock. Unlike
   * {@link releaseReservedItems} this works whatever state the reservation
   * reached, because the goods came back physically — a consumed reservation
   * (any order that got as far as COMPLETED) is exactly the case a release
   * cannot rewind. Non-fatal: a stock write must not sink the refund, but every
   * failure is logged so the shortfall is greppable in the service log.
   */
  private async restockReturnedItems(
    items: StockReservationItem[],
    reservationKey: string,
  ): Promise<void> {
    // Fanned out (SWEEP-1005-02): one PG transaction per line, so serially a
    // 20-line return outran the caller's budget at the prod RTT. Lines lock
    // their own stock row, and a repeated row just serializes on its lock.
    await Promise.all(
      (items ?? []).map((item) =>
        this.restockReturnedItem(item, reservationKey),
      ),
    );
  }

  private async restockReturnedItem(
    item: StockReservationItem,
    reservationKey: string,
  ): Promise<void> {
    try {
      const restocked = await firstValueFrom(
        this.inventoryClient
          .send<boolean>(
            INVENTORY_MESSAGE_PATTERNS.INVENTORY_RESTOCK_RETURNED,
            {
              productId: item.productId,
              quantity: item.quantity,
              skuId: item.skuId ?? undefined,
              reservationKey,
            },
          )
          .pipe(timeout(TCP_TIMEOUT_MS.WRITE)),
      );
      if (!restocked) {
        this.logger.error(
          `[ORDERS] Return restock rejected for product ${item.productId} (qty ${item.quantity}, reservation ${reservationKey})`,
        );
      }
    } catch (error) {
      this.logger.error(
        `[ORDERS] Return restock failed for product ${item.productId}: ${String(error)}`,
      );
    }
  }

  private async releaseReservedItems(
    items: StockReservationItem[],
    reservationKey: string,
    throwOnFailure = false,
  ): Promise<void> {
    const failedProductIds = await this.transitionReservedItems(
      INVENTORY_MESSAGE_PATTERNS.INVENTORY_RELEASE_STOCK_MANY,
      items,
      reservationKey,
    );
    if (failedProductIds.length > 0) {
      this.logger.error(
        `[ORDERS] Failed to compensate reservation ${reservationKey} for product(s) ${failedProductIds.join(", ")}`,
      );
    }
    if (throwOnFailure && failedProductIds.length > 0) {
      throw new ServiceUnavailableException(
        ORDER_MESSAGE.RESERVATION_COMPENSATION_FAILED(
          failedProductIds.join(", "),
        ),
      );
    }
  }

  /**
   * Release or consume every line of one reservation in a single inventory
   * call (SWEEP-1005-02) — N serial calls outran the WRITE budget at the prod
   * RTT. Answers the product ids that did NOT reach the target state; a
   * transport failure or timeout counts every line as failed, because the
   * per-line ledger makes a later retry of the whole batch safe.
   */
  private async transitionReservedItems(
    pattern:
      | typeof INVENTORY_MESSAGE_PATTERNS.INVENTORY_RELEASE_STOCK_MANY
      | typeof INVENTORY_MESSAGE_PATTERNS.INVENTORY_CONSUME_RESERVED_STOCK_MANY,
    items: StockReservationItem[],
    reservationKey: string,
  ): Promise<number[]> {
    if (!items?.length) return [];
    try {
      const reply = await firstValueFrom(
        this.inventoryClient
          .send<TransitionStockManyResult>(pattern, {
            items: items.map((item) => ({
              productId: item.productId,
              quantity: item.quantity,
              skuId: item.skuId ?? null,
            })),
            reservationKey,
          })
          .pipe(timeout(TCP_TIMEOUT_MS.WRITE)),
      );
      return reply?.failedProductIds ?? [];
    } catch (error) {
      this.logger.error(
        `[ORDERS] ${pattern} failed for reservation ${reservationKey}: ${String(error)}`,
      );
      return items.map((item) => item.productId);
    }
  }

  /**
   * Price the shipping leg for a checkout that has not been committed yet.
   *
   * Two failure classes, deliberately handled differently (PRODTEST-0806 #2):
   *
   * - **GHN refuses the address** (unknown district, ward from another district,
   *   free-text that resolves to nothing → `BadRequestException`). The refusal
   *   is deterministic: `buildShippingOrderBody` is shared with
   *   `createShippingOrder`, so a waybill for this address can NEVER be cut.
   *   Swallowing it booked an order at fee 0 that ready-to-ship could only
   *   reject forever, leaving cancel as the buyer's single option. Propagate it
   *   instead — nothing is reserved or committed at this point, so the buyer
   *   gets the same actionable 400 that `POST /api/order/shipping-fee` already
   *   returns and can fix the address before an order exists.
   * - **GHN is unreachable** (outage, timeout, circuit open → 503/500). Nothing
   *   is wrong with the order, so stay fail-open: place it at fee 0 and let
   *   ready-to-ship cut the waybill on retry.
   */
  private async getShippingFeeOrZero(
    shippingAddress: string,
    codAmount: number,
    items: Array<{
      productName: string;
      quantity: number;
      price: number;
      weight?: number;
    }>,
    resolvedIds?: GhnResolvedAddress,
  ): Promise<number> {
    try {
      const preview = await this.ghnService.previewShippingFee(
        shippingAddress,
        codAmount,
        items.map(
          (i): GhnShippingItem => ({
            productName: i.productName,
            quantity: i.quantity,
            price: i.price,
            weight: i.weight,
          }),
        ),
        resolvedIds,
      );
      return preview.shippingFee;
    } catch (err) {
      if (err instanceof BadRequestException) {
        throw err;
      }
      this.logger.warn(
        `[ORDERS] GHN fee preview failed — shipping fee defaulted to 0: ${String(err)}`,
      );
      return 0;
    }
  }

  async calculateShippingFee(
    shippingAddress: string,
    items: Array<{
      productName?: string;
      quantity: number;
      price?: number;
      weight?: number;
    }>,
    resolvedIds?: GhnResolvedAddress,
  ): Promise<ShippingFeePreview> {
    return this.ghnService.previewShippingFee(
      shippingAddress,
      0,
      items.map(
        (i): GhnShippingItem => ({
          productName: i.productName ?? "item",
          quantity: i.quantity,
          price: Math.round(Number(i.price ?? 0)),
          weight: i.weight,
        }),
      ),
      resolvedIds,
    );
  }

  // GHN master-data proxies for the storefront address dropdowns — delegate to
  // the cached GHN reads so the FE can build cascading province/district/ward
  // selectors that yield GHN codes (the fee preview / waybill later consume).
  async listShippingProvinces(): Promise<{ id: number; name: string }[]> {
    return this.ghnService.listProvinces();
  }

  async listShippingDistricts(
    provinceId: number,
  ): Promise<{ id: number; name: string }[]> {
    return this.ghnService.listDistricts(provinceId);
  }

  async listShippingWards(
    districtId: number,
  ): Promise<{ id: string; name: string }[]> {
    return this.ghnService.listWards(districtId);
  }

  /**
   * Buyer order history. `q` is an order-code search: a case-insensitive
   * substring match on the order public id, ANDed with `status` so the returned
   * `total` describes the searched set (the FE search box paginates on it).
   * The `ord_` prefix is optional in the input because buyers paste fragments.
   */
  async getOrdersByUser(
    userId: number,
    page: number = 1,
    limit: number = 10,
    status?: OrderStatus[],
    q?: string,
  ): Promise<PaginatedResponse<Order>> {
    const term = q?.trim();
    const [data, total] = await this.orderRepository.findAndCount({
      where: {
        userId,
        ...(status?.length ? { status: In(status) } : {}),
        ...(term ? { publicId: Like(`%${escapeLikeTerm(term)}%`) } : {}),
      },
      relations: ["items"],
      order: { createdAt: "DESC" },
      skip: (page - 1) * limit,
      take: limit,
    });
    return PaginatedResponse.of(data, total, page, limit);
  }

  /**
   * Server-side order counts grouped by status for a single buyer. The FE tab
   * badges need totals across the whole order history, not just the loaded page,
   * so this aggregates with a single GROUP BY query (P1-02). Returns every
   * `OrderStatus` key (zero-filled) plus an `all` total.
   */
  async getStatusCountsByUser(userId: number): Promise<Record<string, number>> {
    const rows = await this.orderRepository
      .createQueryBuilder("order")
      .select("order.status", "status")
      .addSelect("COUNT(*)", "count")
      .where("order.userId = :userId", { userId })
      .groupBy("order.status")
      .getRawMany<{ status: string; count: string }>();

    const counts: Record<string, number> = { all: 0 };
    for (const status of Object.values(OrderStatus)) {
      counts[status] = 0;
    }
    for (const row of rows) {
      const count = Number(row.count);
      counts[row.status] = count;
      counts.all += count;
    }
    return counts;
  }

  /**
   * RAIL-RANK-01 — sellers ranked by units sold over the rolling window. The
   * caller (gateway) filters out inactive / non-shop accounts and backfills, so
   * this over-returns up to TOP_SELLING_MAX_ROWS rather than exactly `limit`.
   */
  async getTopSellingSellers(
    query: TopSellingQuery,
  ): Promise<TopSellingSeller[]> {
    const rows = await this.buildTopSellingQuery(query.limit)
      .select("oi.sellerId", "sellerId")
      .addSelect("SUM(oi.quantity)", "soldCount")
      .addSelect("COUNT(DISTINCT o.id)", "orderCount")
      .groupBy("oi.sellerId")
      .orderBy("soldCount", "DESC")
      .addOrderBy("orderCount", "DESC")
      .addOrderBy("oi.sellerId", "ASC")
      .getRawMany<{ sellerId: string; soldCount: string }>();

    return rows.map((row) => ({
      sellerId: Number(row.sellerId),
      soldCount: Number(row.soldCount),
    }));
  }

  /**
   * RAIL-RANK-01 — products ranked by units sold over the rolling window.
   * `productPublicId` is the order-time snapshot (NULL on rows older than
   * 2026-07-17); the gateway resolves products by the internal id anyway.
   */
  async getTopSellingProducts(
    query: TopSellingQuery,
  ): Promise<TopSellingProduct[]> {
    const rows = await this.buildTopSellingQuery(query.limit)
      .select("oi.productId", "productId")
      .addSelect("MAX(oi.productPublicId)", "productPublicId")
      .addSelect("SUM(oi.quantity)", "soldCount")
      .addSelect("COUNT(DISTINCT o.id)", "orderCount")
      .groupBy("oi.productId")
      .orderBy("soldCount", "DESC")
      .addOrderBy("orderCount", "DESC")
      .addOrderBy("oi.productId", "ASC")
      .getRawMany<{
        productId: string;
        productPublicId: string | null;
        soldCount: string;
      }>();

    return rows.map((row) => ({
      productId: Number(row.productId),
      productPublicId: row.productPublicId ?? null,
      soldCount: Number(row.soldCount),
    }));
  }

  private buildTopSellingQuery(
    requestedLimit: number | undefined,
  ): SelectQueryBuilder<OrderItem> {
    const rowLimit = Math.min(
      Math.max(Number(requestedLimit) || TOP_SELLING_MAX_ROWS, 1),
      TOP_SELLING_MAX_ROWS,
    );
    // A rolling window is zone-independent (an instant minus N days), so this
    // is not one of the calendar-day windows EXPORT-TZ-01 governs.
    const sinceDate = new Date(
      Date.now() - TOP_SELLING_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    );
    return this.orderItemRepository
      .createQueryBuilder("oi")
      .innerJoin("oi.order", "o")
      .where("o.status IN (:...statuses)", { statuses: TOP_SELLING_STATUSES })
      .andWhere("o.createdAt >= :sinceDate", { sinceDate })
      .limit(rowLimit);
  }

  /**
   * F4 — dashboard analytics. When `sellerId` is a number the aggregates are
   * scoped to that seller's orders/items; when it is null they are global
   * (admin / shipping console). Revenue is goods revenue — SUM(price *
   * quantity) over `order_items` in COMPLETED orders — so it is consistent with
   * `topProducts` revenue and excludes shipping fees (paid to GHN) and voucher
   * discounts. `statusDistribution` counts every order created in the window
   * regardless of status so pending/canceled/refunded stay visible.
   */
  async getAnalytics(query: AnalyticsQuery): Promise<OrderAnalytics> {
    const interval: "day" | "month" =
      query.interval === "month" ? "month" : "day";
    const topN = Math.min(Math.max(query.topN ?? 5, 1), 50);
    const { fromDate, toDate } = this.resolveAnalyticsRange(
      query.from,
      query.to,
    );
    const sellerId = query.sellerId;
    const dateFormat = interval === "month" ? "%Y-%m" : "%Y-%m-%d";

    // 1. Status distribution — every order created in the window.
    const statusQb = this.orderRepository
      .createQueryBuilder("order")
      .select("order.status", "status")
      .addSelect("COUNT(*)", "count")
      .where("order.createdAt BETWEEN :fromDate AND :toDate", {
        fromDate,
        toDate,
      })
      .groupBy("order.status");
    if (sellerId != null) {
      statusQb.andWhere("order.sellerId = :sellerId", { sellerId });
    }
    const statusRows = await statusQb.getRawMany<{
      status: string;
      count: string;
    }>();

    const statusDistribution: Record<string, number> = {};
    for (const status of Object.values(OrderStatus)) {
      statusDistribution[status] = 0;
    }
    let totalOrders = 0;
    for (const row of statusRows) {
      const count = Number(row.count);
      statusDistribution[row.status] = count;
      totalOrders += count;
    }
    const completedOrders = statusDistribution[OrderStatus.COMPLETED] ?? 0;

    // 2. Revenue over time — goods revenue from COMPLETED orders per period.
    //
    // EXPORT-TZ-01: the bucket is a VN calendar day, so the shift has to be
    // applied inside SQL — this grouping is the one place the raw column is
    // compared and JS never sees it. `vnWallClockShiftMinutes` is a locally
    // computed integer (420 on a UTC prod box, 0 on a UTC+7 dev box), which is
    // why interpolating it is safe. Without it the bounds would be VN while
    // the labels stayed UTC, and a chart could carry a point dated the day
    // BEFORE the window it was asked for.
    const vnShiftMinutes = vnWallClockShiftMinutes(fromDate);
    const createdAtVn =
      vnShiftMinutes === 0
        ? "o.createdAt"
        : `o.createdAt + INTERVAL ${Number(vnShiftMinutes)} MINUTE`;
    const revenueQb = this.orderItemRepository
      .createQueryBuilder("oi")
      .innerJoin("oi.order", "o")
      .select(`DATE_FORMAT(${createdAtVn}, '${dateFormat}')`, "period")
      .addSelect("SUM(oi.price * oi.quantity)", "revenue")
      .addSelect("COUNT(DISTINCT o.id)", "orderCount")
      .where("o.status = :status", { status: OrderStatus.COMPLETED })
      .andWhere("o.createdAt BETWEEN :fromDate AND :toDate", {
        fromDate,
        toDate,
      })
      .groupBy("period")
      .orderBy("period", "ASC");
    if (sellerId != null) {
      revenueQb.andWhere("oi.sellerId = :sellerId", { sellerId });
    }
    const revenueRows = await revenueQb.getRawMany<{
      period: string;
      revenue: string | null;
      orderCount: string;
    }>();

    const revenueOverTime: RevenuePoint[] = revenueRows.map((row) => ({
      period: row.period,
      revenue: Math.round(Number(row.revenue ?? 0)),
      orderCount: Number(row.orderCount),
    }));
    const totalRevenue = revenueOverTime.reduce(
      (sum, point) => sum + point.revenue,
      0,
    );

    // 3. Top products by quantity sold (COMPLETED orders only).
    const topQb = this.orderItemRepository
      .createQueryBuilder("oi")
      .innerJoin("oi.order", "o")
      .select("oi.productId", "productId")
      .addSelect("MAX(oi.productName)", "productName")
      .addSelect("SUM(oi.quantity)", "quantitySold")
      .addSelect("SUM(oi.price * oi.quantity)", "revenue")
      .where("o.status = :status", { status: OrderStatus.COMPLETED })
      .andWhere("o.createdAt BETWEEN :fromDate AND :toDate", {
        fromDate,
        toDate,
      })
      .groupBy("oi.productId")
      .orderBy("quantitySold", "DESC")
      .limit(topN);
    if (sellerId != null) {
      topQb.andWhere("oi.sellerId = :sellerId", { sellerId });
    }
    const topRows = await topQb.getRawMany<{
      productId: string;
      productName: string;
      quantitySold: string;
      revenue: string | null;
    }>();

    const topProducts: TopProduct[] = topRows.map((row) => ({
      productId: Number(row.productId),
      productName: row.productName,
      quantitySold: Number(row.quantitySold),
      revenue: Math.round(Number(row.revenue ?? 0)),
    }));

    return {
      scope: sellerId != null ? "seller" : "global",
      from: fromDate.toISOString(),
      to: toDate.toISOString(),
      interval,
      summary: {
        totalRevenue,
        completedOrders,
        totalOrders,
        averageOrderValue:
          completedOrders > 0 ? Math.round(totalRevenue / completedOrders) : 0,
      },
      revenueOverTime,
      statusDistribution,
      topProducts,
    };
  }

  /**
   * Resolve the analytics window. Both bounds are optional; defaults to the
   * last 30 days. Dates are treated as calendar-day granular — `from` snaps to
   * start-of-day and `to` to end-of-day (inclusive).
   *
   * EXPORT-TZ-01: the day is a **Vietnamese** calendar day, pinned regardless
   * of the server's zone. This used to snap with `setHours()`, i.e. in the
   * process's local time — which on prod (UTC) silently shifted the window 7
   * hours, so a seller asking for 1–19 September got 07:00 on the 1st through
   * 06:59 on the 20th. That does not just mislabel rows, it DROPS the ones
   * placed between midnight and 07:00 on the first day and invents rows from
   * the day after the last. A missing row in an export is the failure mode
   * worth the most care here: nothing in the file hints that it is incomplete.
   */
  private resolveAnalyticsRange(
    from?: string,
    to?: string,
  ): { fromDate: Date; toDate: Date } {
    let toDate: Date;
    if (to) {
      const resolvedTo = endOfVnDay(to);
      if (!resolvedTo) {
        throw new BadRequestException(ORDER_MESSAGE.INVALID_TO_DATE(to));
      }
      toDate = resolvedTo;
    } else {
      // No `to` means "up to now" — an instant, not a day, so it is NOT
      // snapped forward; snapping would include orders not yet placed.
      toDate = new Date();
    }

    let fromDate: Date;
    if (from) {
      const resolvedFrom = startOfVnDay(from);
      if (!resolvedFrom) {
        throw new BadRequestException(ORDER_MESSAGE.INVALID_FROM_DATE(from));
      }
      fromDate = resolvedFrom;
    } else {
      fromDate = startOfVnDayBefore(toDate, 30);
    }

    if (fromDate.getTime() > toDate.getTime()) {
      throw new BadRequestException(ORDER_MESSAGE.FROM_AFTER_TO);
    }
    return { fromDate, toDate };
  }

  /**
   * Admin list. Shares the `q` order-code search with `getOrdersByUser` because
   * both are driven by the same gateway query DTO — leaving it unwired here
   * would advertise a `?q=` in Swagger that silently returns unfiltered rows.
   */
  async getAllOrders(
    page: number = 1,
    limit: number = 10,
    status?: OrderStatus[],
    q?: string,
  ): Promise<PaginatedResponse<Order>> {
    const term = q?.trim();
    const where = {
      ...(status?.length ? { status: In(status) } : {}),
      ...(term ? { publicId: Like(`%${escapeLikeTerm(term)}%`) } : {}),
    };
    // Items are attached in a second query: `relations` + skip/take makes
    // TypeORM page through a DISTINCT join and COUNT(DISTINCT) over every
    // order_items row, which cost ~180ms at 50k orders (vs ~15ms this way).
    const [data, total] = await this.orderRepository.findAndCount({
      ...(Object.keys(where).length ? { where } : {}),
      order: { createdAt: "DESC", id: "DESC" },
      skip: (page - 1) * limit,
      take: limit,
    });
    return PaginatedResponse.of(
      await this.attachOrderItems(data),
      total,
      page,
      limit,
    );
  }

  /** Loads every item of `orders` in one IN query and sets `order.items`. */
  private async attachOrderItems(orders: Order[]): Promise<Order[]> {
    if (orders.length === 0) return orders;
    const orderItems = await this.orderItemRepository.find({
      where: { orderId: In(orders.map((order) => order.id)) },
      order: { id: "ASC" },
    });
    const itemsByOrderId = new Map<number, OrderItem[]>();
    for (const orderItem of orderItems) {
      const siblings = itemsByOrderId.get(orderItem.orderId) ?? [];
      siblings.push(orderItem);
      itemsByOrderId.set(orderItem.orderId, siblings);
    }
    for (const order of orders) {
      order.items = itemsByOrderId.get(order.id) ?? [];
    }
    return orders;
  }

  async getAdminGhnOrders(
    query: AdminGhnOrderListQuery,
  ): Promise<PaginatedResponse<AdminGhnOrderListItem>> {
    const page = query.page;
    const limit = query.limit;
    const qb = this.orderRepository
      .createQueryBuilder("order")
      .orderBy("order.updatedAt", "DESC")
      .skip((page - 1) * limit)
      .take(limit);

    if (query.status) {
      qb.andWhere("order.status = :status", { status: query.status });
    }
    if (query.hasGhnCode === true) {
      qb.andWhere("order.ghnOrderCode IS NOT NULL");
    } else if (query.hasGhnCode === false) {
      qb.andWhere("order.ghnOrderCode IS NULL");
    }
    if (query.ghnStatus) {
      qb.andWhere(
        `order.id IN (
          SELECT DISTINCT shipping_history.order_id
          FROM shipping_history
          WHERE shipping_history.ghn_status = :ghnStatus
        )`,
        { ghnStatus: query.ghnStatus },
      );
    }
    if (query.search) {
      const search = query.search.trim();
      const searchId = Number(search);
      qb.andWhere(
        new Brackets((where) => {
          where.where("order.ghnOrderCode LIKE :search", {
            search: `%${search}%`,
          });
          where.orWhere("order.shippingAddress LIKE :search", {
            search: `%${search}%`,
          });
          if (Number.isInteger(searchId)) {
            where.orWhere("order.id = :searchId", { searchId });
          }
          if (isPublicId(PUBLIC_ID_PREFIXES.ORDER, search)) {
            where.orWhere("order.publicId = :searchPublicId", {
              searchPublicId: search,
            });
          }
        }),
      );
    }
    if (query.dateFrom) {
      qb.andWhere("order.createdAt >= :dateFrom", {
        dateFrom: new Date(query.dateFrom),
      });
    }
    if (query.dateTo) {
      qb.andWhere("order.createdAt <= :dateTo", {
        dateTo: new Date(query.dateTo),
      });
    }

    const [orders, total] = await qb.getManyAndCount();
    const latestHistory = await this.findLatestShippingHistory(
      orders.map((order) => order.id),
    );
    const data = orders.map((order) =>
      this.toAdminGhnOrderListItem(order, latestHistory.get(order.id)),
    );
    return PaginatedResponse.of(data, total, page, limit);
  }

  async getAdminGhnOrderDetail(orderId: number): Promise<AdminGhnOrderDetail> {
    const order = await this.orderRepository.findOne({
      where: { id: orderId },
      relations: ["items"],
    });
    if (!order) {
      throw new NotFoundException(ORDER_MESSAGE.NOT_FOUND(orderId));
    }

    const latestHistory = await this.findLatestShippingHistory([order.id]);
    const latest = latestHistory.get(order.id);

    let ghnDetail: GhnOrderDetail | null = null;
    let ghnDetailError: string | null = null;
    if (order.ghnOrderCode) {
      try {
        ghnDetail = await this.ghnService.getOrderDetail(order.ghnOrderCode);
      } catch (error) {
        ghnDetailError = this.toErrorMessage(error);
      }
    }

    // Demo mode: the operator drives the GHN lifecycle through `demo-status`
    // instead of real GHN webhooks, but the GHN sandbox never advances a
    // waybill — so live `getOrderDetail` stays stuck (e.g. ready_to_pick) and
    // contradicts the demo-driven local status/history. When demo mode is on
    // and the latest history row is a demo-driven status, make it authoritative
    // for the GHN-side field, mirroring how a real webhook would have mutated
    // GHN's own system. Outside demo mode, live GHN wins unchanged.
    if (
      process.env.GHN_DEMO_ENDPOINTS_ENABLED === "true" &&
      latest?.action === "demo_status" &&
      latest.ghnStatus
    ) {
      ghnDetail = this.buildDemoGhnDetail(
        ghnDetail,
        order.ghnOrderCode,
        latest.ghnStatus,
      );
      ghnDetailError = null;
    }

    return {
      localOrder: this.toAdminGhnLocalOrder(order),
      ghnDetail,
      ghnDetailError,
      lastGhnStatus: latest?.ghnStatus ?? null,
      lastSyncedAt: latest?.createdAt ?? null,
      availableActions: this.getAvailableShippingActions(order),
    };
  }

  /**
   * Overlay a demo-driven GHN status onto the detail surfaced to the console.
   * When live GHN detail was fetched, only its `status` is overridden so the
   * real receiver/COD fields are preserved; when it was null (no waybill yet,
   * or the live fetch failed) a minimal detail is synthesized so the GHN status
   * badge still reflects the demo state. DEMO ONLY — only reached when
   * `GHN_DEMO_ENDPOINTS_ENABLED === "true"`.
   */
  private buildDemoGhnDetail(
    liveDetail: GhnOrderDetail | null,
    orderCode: string | null,
    demoStatus: string,
  ): GhnOrderDetail {
    if (liveDetail) {
      return { ...liveDetail, status: demoStatus };
    }
    return {
      orderCode: orderCode ?? "",
      status: demoStatus,
      codAmount: null,
      totalFee: null,
      expectedDeliveryTime: null,
      leadtime: null,
      toName: null,
      toPhone: null,
      toAddress: null,
      fromName: null,
      fromPhone: null,
      raw: {},
    };
  }

  async syncAdminGhnOrder(
    orderId: number,
    actorId: number | null,
  ): Promise<AdminGhnSyncResult> {
    const order = await this.orderRepository.findOne({
      where: { id: orderId },
      relations: ["items"],
    });
    if (!order) {
      throw new NotFoundException(ORDER_MESSAGE.NOT_FOUND(orderId));
    }
    if (!order.ghnOrderCode) {
      throw new BadRequestException(
        ORDER_MESSAGE.NO_GHN_ORDER_CODE(order.publicId ?? String(order.id)),
      );
    }

    const previousStatus = order.status ?? OrderStatus.PENDING;
    let detail: GhnOrderDetail;
    try {
      detail = await this.ghnService.getOrderDetail(order.ghnOrderCode);
    } catch (error) {
      await this.recordShippingHistory({
        orderId: order.id,
        type: ShippingHistoryType.MANUAL_SYNC,
        actorId,
        action: "sync_detail",
        previousStatus,
        newStatus: previousStatus,
        ghnStatus: null,
        success: false,
        message: this.toErrorMessage(error),
        payloadSummary: { orderCode: order.ghnOrderCode },
      });
      throw error;
    }

    if (!detail.status) {
      const message = ORDER_MESSAGE.GHN_DETAIL_STATUS_MISSING;
      const history = await this.recordShippingHistory({
        orderId: order.id,
        type: ShippingHistoryType.MANUAL_SYNC,
        actorId,
        action: "sync_detail",
        previousStatus,
        newStatus: previousStatus,
        ghnStatus: null,
        success: false,
        message,
        payloadSummary: { orderCode: order.ghnOrderCode },
      });
      throw new BadRequestException(
        ORDER_MESSAGE.GHN_DETAIL_STATUS_MISSING_WITH_HISTORY(
          message,
          history.id,
        ),
      );
    }

    // GHN-ETA-01: the detail we just fetched carries the current ETA, so the
    // refresh is free here. This is the ONLY refresh point — the webhook
    // payload has no ETA and re-fetching one per status event would put a GHN
    // call on every callback.
    //
    // The two GHN endpoints name the same value differently, verified against
    // the live sandbox: /shipping-order/create answers with
    // `expected_delivery_time`, /shipping-order/detail leaves that field null
    // and puts the identical timestamp in `leadtime`. Reading only the first
    // one made every sync a silent no-op.
    await this.refreshExpectedDeliveryTime(
      order,
      detail.expectedDeliveryTime ?? detail.leadtime,
    );

    const result = await this.applyGhnStatus(order, detail.status);
    const history = await this.recordShippingHistory({
      orderId: order.id,
      type: ShippingHistoryType.MANUAL_SYNC,
      actorId,
      action: "sync_detail",
      previousStatus: result.previousStatus ?? null,
      newStatus: result.newStatus ?? null,
      ghnStatus: detail.status,
      success: true,
      message: result.message,
      payloadSummary: {
        orderCode: detail.orderCode,
        changed: result.changed,
      },
    });

    return {
      orderId: order.publicId ?? String(order.id),
      previousStatus: result.previousStatus,
      newStatus: result.newStatus,
      ghnStatus: detail.status,
      syncedAt: history.createdAt,
    };
  }

  /**
   * DEMO-ONLY: simulate a GHN status change without calling the real GHN API,
   * so a demo can drive the full lifecycle (picking → delivering → delivered)
   * that the GHN sandbox never advances on its own. Behaves exactly like an
   * inbound webhook/sync — it runs the supplied status through the same
   * `applyGhnStatus` mapping (forward-only, terminal-safe), records a
   * `shipping_history` row and updates the order — but the GHN-side status is
   * provided by the caller instead of fetched. Gated behind
   * `GHN_DEMO_ENDPOINTS_ENABLED` so it can never be reached in production.
   */
  async setDemoGhnStatus(
    orderId: number,
    actorId: number | null,
    ghnStatus: string,
  ): Promise<AdminGhnSyncResult> {
    if (process.env.GHN_DEMO_ENDPOINTS_ENABLED !== "true") {
      throw new ForbiddenException(ORDER_MESSAGE.GHN_DEMO_DISABLED);
    }

    const order = await this.orderRepository.findOne({
      where: { id: orderId },
      relations: ["items"],
    });
    if (!order) {
      throw new NotFoundException(ORDER_MESSAGE.NOT_FOUND(orderId));
    }

    const result = await this.applyGhnStatus(order, ghnStatus);
    const history = await this.recordShippingHistory({
      orderId: order.id,
      type: ShippingHistoryType.MANUAL_SYNC,
      actorId,
      action: "demo_status",
      previousStatus: result.previousStatus ?? null,
      newStatus: result.newStatus ?? null,
      ghnStatus,
      success: true,
      message: result.message,
      payloadSummary: {
        orderCode: order.ghnOrderCode,
        changed: result.changed,
        demo: true,
      },
    });

    return {
      orderId: order.publicId ?? String(order.id),
      previousStatus: result.previousStatus,
      newStatus: result.newStatus,
      ghnStatus,
      syncedAt: history.createdAt,
    };
  }

  async cancelAdminGhnOrder(
    orderId: number,
    actorId: number | null,
  ): Promise<AdminGhnActionResult> {
    return this.applyAdminGhnAction(orderId, actorId, "cancel");
  }

  async returnAdminGhnOrder(
    orderId: number,
    actorId: number | null,
  ): Promise<AdminGhnActionResult> {
    return this.applyAdminGhnAction(orderId, actorId, "return");
  }

  /**
   * Drives a GHN shop-callable switch-status action (cancel / return) for a
   * single waybill, then reconciles the local order. Both actions resolve the
   * order to CANCELED locally (GHN return = parcel sent back to the shop), so
   * the success path reuses `finalizeGhnCancellation` (release reserved stock +
   * publish ORDER_CANCELED_EVENT). If GHN rejects the action the local order is
   * left untouched, an ACTION history row is recorded with `success:false`, and
   * the error propagates so the gateway surfaces it as 4xx/5xx.
   */
  private async applyAdminGhnAction(
    orderId: number,
    actorId: number | null,
    action: AdminGhnActionType,
  ): Promise<AdminGhnActionResult> {
    const order = await this.orderRepository.findOne({
      where: { id: orderId },
      relations: ["items"],
    });
    if (!order) {
      throw new NotFoundException(ORDER_MESSAGE.NOT_FOUND(orderId));
    }
    if (!order.ghnOrderCode) {
      throw new BadRequestException(
        ORDER_MESSAGE.NO_GHN_ORDER_CODE(order.publicId ?? String(order.id)),
      );
    }
    if (!this.getAvailableShippingActions(order).includes(action)) {
      throw new BadRequestException(
        ORDER_MESSAGE.GHN_ACTION_NOT_ALLOWED(
          action,
          order.publicId ?? String(order.id),
          order.status,
        ),
      );
    }

    const ghnOrderCode = order.ghnOrderCode;
    const previousStatus = order.status ?? OrderStatus.PENDING;

    try {
      if (action === "cancel") {
        await this.ghnService.cancelShippingOrder(ghnOrderCode);
      } else {
        await this.ghnService.returnShippingOrder(ghnOrderCode);
      }
    } catch (error) {
      await this.tryRecordShippingHistory({
        orderId: order.id,
        type: ShippingHistoryType.ACTION,
        actorId,
        action,
        previousStatus,
        newStatus: previousStatus,
        ghnStatus: null,
        success: false,
        message: this.toErrorMessage(error),
        payloadSummary: { orderCode: ghnOrderCode },
      });
      throw error;
    }

    // GHN accepted the action — flip the local order to CANCELED exactly once.
    const updateResult = await this.orderRepository.update(
      { id: order.id, status: previousStatus },
      { status: OrderStatus.CANCELED },
    );
    const changed = updateResult.affected === 1;
    if (changed) {
      order.status = OrderStatus.CANCELED;
      await this.recordStatusTransition(
        order.id,
        previousStatus,
        OrderStatus.CANCELED,
      );
      await this.finalizeGhnCancellation(order);
    } else {
      this.logger.warn(
        `[GHN] Order ${order.id} changed concurrently; GHN ${action} accepted but local status not flipped`,
      );
    }

    const message = changed
      ? ORDER_MESSAGE.GHN_ACTION_ACCEPTED_CANCELED(action)
      : ORDER_MESSAGE.GHN_ACTION_ACCEPTED_CONCURRENT(action);
    const history = await this.recordShippingHistory({
      orderId: order.id,
      type: ShippingHistoryType.ACTION,
      actorId,
      action,
      previousStatus,
      newStatus: changed ? OrderStatus.CANCELED : previousStatus,
      ghnStatus: null,
      success: true,
      message,
      payloadSummary: { orderCode: ghnOrderCode, changed },
    });

    return {
      orderId: order.publicId ?? String(order.id),
      action,
      ghnOrderCode,
      previousStatus,
      newStatus: changed ? OrderStatus.CANCELED : previousStatus,
      success: true,
      message,
      actionedAt: history.createdAt,
    };
  }

  /**
   * Update the COD amount on a GHN waybill and mirror it to the local order.
   * Only valid while the parcel is still editable (CONFIRMED / PROCESSING, with
   * a GHN code). GHN is the final arbiter: if it rejects the edit the local
   * order is left untouched, a `success:false` ACTION row is recorded, and the
   * error propagates so the gateway surfaces it as 4xx/5xx.
   */
  async updateAdminGhnCod(
    orderId: number,
    actorId: number | null,
    codAmount: number,
  ): Promise<AdminGhnUpdateCodResult> {
    if (!Number.isFinite(codAmount) || codAmount < 0) {
      throw new BadRequestException(ORDER_MESSAGE.COD_AMOUNT_INVALID);
    }
    const order = await this.loadEditableGhnOrder(orderId, "update_cod");
    const ghnOrderCode = order.ghnOrderCode as string;
    const previousCodAmount = Number(order.codAmount ?? 0);
    const newCodAmount = Math.round(codAmount);

    try {
      await this.ghnService.updateOrderCod(ghnOrderCode, newCodAmount);
    } catch (error) {
      await this.tryRecordShippingHistory({
        orderId: order.id,
        type: ShippingHistoryType.ACTION,
        actorId,
        action: "update_cod",
        previousStatus: order.status ?? null,
        newStatus: order.status ?? null,
        ghnStatus: null,
        success: false,
        message: this.toErrorMessage(error),
        payloadSummary: { orderCode: ghnOrderCode, newCodAmount },
      });
      throw error;
    }

    order.codAmount = newCodAmount;
    await this.orderRepository.update(
      { id: order.id },
      { codAmount: newCodAmount },
    );

    const message = ORDER_MESSAGE.GHN_COD_UPDATED(
      previousCodAmount,
      newCodAmount,
    );
    const history = await this.recordShippingHistory({
      orderId: order.id,
      type: ShippingHistoryType.ACTION,
      actorId,
      action: "update_cod",
      previousStatus: order.status ?? null,
      newStatus: order.status ?? null,
      ghnStatus: null,
      success: true,
      message,
      payloadSummary: {
        orderCode: ghnOrderCode,
        previousCodAmount,
        newCodAmount,
      },
    });

    return {
      orderId: order.publicId ?? String(order.id),
      action: "update_cod",
      ghnOrderCode,
      previousCodAmount,
      newCodAmount,
      success: true,
      message,
      actionedAt: history.createdAt,
    };
  }

  /**
   * Update the receiver name/phone/address on a GHN waybill and mirror the
   * changed parts back onto the local pipe-delimited `shippingAddress`. Same
   * editable-window + GHN-arbiter + history semantics as `updateAdminGhnCod`.
   */
  async updateAdminGhnReceiver(
    orderId: number,
    actorId: number | null,
    receiver: AdminGhnReceiverUpdateInput,
  ): Promise<AdminGhnUpdateReceiverResult> {
    const update: GhnReceiverUpdate = {};
    const updatedFields: string[] = [];
    if (this.hasText(receiver.toName)) {
      update.toName = receiver.toName.trim();
      updatedFields.push("toName");
    }
    if (this.hasText(receiver.toPhone)) {
      update.toPhone = receiver.toPhone.trim();
      updatedFields.push("toPhone");
    }
    if (this.hasText(receiver.toAddress)) {
      update.toAddress = receiver.toAddress.trim();
      updatedFields.push("toAddress");
    }
    if (updatedFields.length === 0) {
      throw new BadRequestException(ORDER_MESSAGE.RECEIVER_FIELDS_REQUIRED);
    }

    const order = await this.loadEditableGhnOrder(orderId, "update_receiver");
    const ghnOrderCode = order.ghnOrderCode as string;

    try {
      await this.ghnService.updateOrderReceiver(ghnOrderCode, update);
    } catch (error) {
      await this.tryRecordShippingHistory({
        orderId: order.id,
        type: ShippingHistoryType.ACTION,
        actorId,
        action: "update_receiver",
        previousStatus: order.status ?? null,
        newStatus: order.status ?? null,
        ghnStatus: null,
        success: false,
        message: this.toErrorMessage(error),
        payloadSummary: {
          orderCode: ghnOrderCode,
          fields: updatedFields.join(","),
        },
      });
      throw error;
    }

    const shippingAddress = this.applyReceiverToShippingAddress(
      order.shippingAddress,
      update,
    );
    order.shippingAddress = shippingAddress;
    await this.orderRepository.update({ id: order.id }, { shippingAddress });

    const message = ORDER_MESSAGE.GHN_RECEIVER_UPDATED(
      updatedFields.join(", "),
    );
    const history = await this.recordShippingHistory({
      orderId: order.id,
      type: ShippingHistoryType.ACTION,
      actorId,
      action: "update_receiver",
      previousStatus: order.status ?? null,
      newStatus: order.status ?? null,
      ghnStatus: null,
      success: true,
      message,
      payloadSummary: {
        orderCode: ghnOrderCode,
        fields: updatedFields.join(","),
      },
    });

    return {
      orderId: order.publicId ?? String(order.id),
      action: "update_receiver",
      ghnOrderCode,
      shippingAddress,
      updatedFields,
      success: true,
      message,
      actionedAt: history.createdAt,
    };
  }

  // Load an order that must have a GHN code and currently allow `action` per the
  // shipping-action matrix; otherwise 404 / 400 just like the cancel/return path.
  private async loadEditableGhnOrder(
    orderId: number,
    action: string,
  ): Promise<Order> {
    const order = await this.orderRepository.findOne({
      where: { id: orderId },
      relations: ["items"],
    });
    if (!order) {
      throw new NotFoundException(ORDER_MESSAGE.NOT_FOUND(orderId));
    }
    if (!order.ghnOrderCode) {
      throw new BadRequestException(
        ORDER_MESSAGE.NO_GHN_ORDER_CODE(order.publicId ?? String(order.id)),
      );
    }
    if (!this.getAvailableShippingActions(order).includes(action)) {
      throw new BadRequestException(
        ORDER_MESSAGE.GHN_ACTION_NOT_ALLOWED(
          action,
          order.publicId ?? String(order.id),
          order.status,
        ),
      );
    }
    return order;
  }

  private hasText(value: string | undefined): value is string {
    return typeof value === "string" && value.trim().length > 0;
  }

  // Replace the name/phone/address parts of the pipe-delimited shippingAddress
  // (name|phone|addr|ward|district|province) while preserving the resolved
  // ward/district/province so future GHN resolution stays intact.
  private applyReceiverToShippingAddress(
    shippingAddress: string,
    update: GhnReceiverUpdate,
  ): string {
    const parts = shippingAddress.split("|");
    while (parts.length < 6) {
      parts.push("");
    }
    if (update.toName !== undefined) parts[0] = update.toName;
    if (update.toPhone !== undefined) parts[1] = update.toPhone;
    if (update.toAddress !== undefined) parts[2] = update.toAddress;
    return parts.join("|");
  }

  async getAdminGhnHistory(orderId: number): Promise<ShippingHistory[]> {
    const exists = await this.orderRepository.exist({ where: { id: orderId } });
    if (!exists) {
      throw new NotFoundException(ORDER_MESSAGE.NOT_FOUND(orderId));
    }
    return this.shippingHistoryRepository.find({
      where: { orderId },
      order: { createdAt: "DESC" },
    });
  }

  /**
   * ORDER-TIMELINE-01 — the buyer-facing history of one order, oldest first.
   * Merges what is known about it: when it was placed and paid (order columns),
   * every recorded local status change (order_status_history) and the carrier
   * events GHN reported (shipping_history). Only successful webhook/sync rows
   * that carry a GHN status are shown, and a consecutive repeat of the same GHN
   * status (a re-sync) collapses into its first sighting. Admin actions, failed
   * calls, actor ids and GHN payloads are never exposed. Ownership is checked
   * by the gateway before this is called.
   */
  async getOrderTimeline(orderId: number): Promise<OrderTimeline> {
    const order = await this.orderRepository.findOne({
      where: { id: orderId },
      select: {
        id: true,
        publicId: true,
        status: true,
        createdAt: true,
        paidAt: true,
      },
    });
    if (!order) {
      throw new NotFoundException(ORDER_MESSAGE.NOT_FOUND(orderId));
    }

    const [transitions, shippingRows] = await Promise.all([
      this.statusHistoryRepository.find({
        where: { orderId },
        order: { createdAt: "ASC", id: "ASC" },
      }),
      this.shippingHistoryRepository.find({
        where: {
          orderId,
          success: true,
          ghnStatus: Not(IsNull()),
          type: In([
            ShippingHistoryType.WEBHOOK,
            ShippingHistoryType.MANUAL_SYNC,
          ]),
        },
        select: { id: true, ghnStatus: true, createdAt: true },
        order: { createdAt: "ASC", id: "ASC" },
      }),
    ]);

    const events: OrderTimelineEvent[] = [
      {
        kind: "placed",
        status: OrderStatus.PENDING,
        ghnStatus: null,
        at: order.createdAt,
      },
    ];
    if (order.paidAt) {
      events.push({
        kind: "paid",
        status: null,
        ghnStatus: null,
        at: order.paidAt,
      });
    }
    for (const transition of transitions) {
      events.push({
        kind: "status",
        status: transition.toStatus as OrderStatus,
        ghnStatus: null,
        at: transition.createdAt,
      });
    }
    let previousGhnStatus: string | null = null;
    for (const row of shippingRows) {
      if (row.ghnStatus === previousGhnStatus) {
        continue;
      }
      previousGhnStatus = row.ghnStatus;
      events.push({
        kind: "shipping",
        status: null,
        ghnStatus: row.ghnStatus,
        at: row.createdAt,
      });
    }
    // Array#sort is stable, so events stamped in the same instant keep the
    // placed → paid → status → shipping order they were pushed in.
    events.sort((left, right) => left.at.getTime() - right.at.getTime());

    return {
      orderId: order.publicId,
      status: order.status ?? OrderStatus.PENDING,
      events,
    };
  }

  private async findLatestShippingHistory(
    orderIds: number[],
  ): Promise<Map<number, ShippingHistory>> {
    if (orderIds.length === 0) {
      return new Map();
    }
    const histories = await this.shippingHistoryRepository.find({
      where: { orderId: In(orderIds) },
      order: { createdAt: "DESC", id: "DESC" },
    });
    const latest = new Map<number, ShippingHistory>();
    for (const history of histories) {
      // `order_id` is a bigint column → mysql2 returns it as a string at
      // runtime, so coerce to number to match the `order.id` (int) lookup key.
      // Without this the map is keyed by "108" but read with 108 → always miss,
      // leaving lastGhnStatus/lastSyncedAt null on every list/detail row.
      const orderId = Number(history.orderId);
      if (!latest.has(orderId)) {
        latest.set(orderId, history);
      }
    }
    return latest;
  }

  private toAdminGhnOrderListItem(
    order: Order,
    latestHistory?: ShippingHistory,
  ): AdminGhnOrderListItem {
    return {
      orderId: order.publicId ?? String(order.id),
      userId: Number(order.userId),
      sellerId: Number(order.sellerId),
      orderStatus: order.status,
      ghnOrderCode: order.ghnOrderCode,
      shippingFee:
        order.shippingFee === null ? null : Number(order.shippingFee ?? 0),
      codAmount: order.codAmount === null ? null : Number(order.codAmount ?? 0),
      paymentMethod: order.paymentMethod,
      lastGhnStatus: latestHistory?.ghnStatus ?? null,
      lastSyncedAt: latestHistory?.createdAt ?? null,
      updatedAt: order.updatedAt,
      availableActions: this.getAvailableShippingActions(order),
    };
  }

  private toAdminGhnLocalOrder(
    order: Order,
  ): AdminGhnOrderDetail["localOrder"] {
    return {
      orderId: order.publicId ?? String(order.id),
      userId: Number(order.userId),
      sellerId: Number(order.sellerId),
      orderStatus: order.status,
      ghnOrderCode: order.ghnOrderCode,
      shippingAddress: order.shippingAddress,
      shippingFee:
        order.shippingFee === null ? null : Number(order.shippingFee ?? 0),
      codAmount: order.codAmount === null ? null : Number(order.codAmount ?? 0),
      paymentMethod: order.paymentMethod,
      total: Number(order.total),
      // PUBID-01: drop each item's numeric `orderId` FK before it leaves the
      // service — the parent's public id already identifies the order.
      items: (order.items ?? []).map((item) => {
        const exposed: Record<string, unknown> = { ...item };
        delete exposed.orderId;
        return exposed as unknown as Omit<OrderItem, "orderId">;
      }),
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
    };
  }

  private getAvailableShippingActions(order: Order): string[] {
    const actions = ["read", "history"];
    if (!order.ghnOrderCode) {
      return actions;
    }
    actions.push("sync");

    const status = order.status;
    const isTerminal =
      status === OrderStatus.CANCELED || status === OrderStatus.COMPLETED;
    if (!isTerminal) {
      // PENDING counts everywhere CONFIRMED does: the waybill is created during
      // checkout, so a brand-new order sits at `pending` locally while GHN
      // already holds it at `ready_to_pick` — the widest editable window there
      // is. Omitting it here left every freshly placed order with no mutating
      // action at all, which is what made the console read-only in practice.
      // Cancel: valid while the parcel has not yet entered active delivery.
      if (
        status === OrderStatus.PENDING ||
        status === OrderStatus.CONFIRMED ||
        status === OrderStatus.PROCESSING ||
        status === OrderStatus.SHIPPED
      ) {
        actions.push("cancel");
      }
      // Return: valid once the parcel is in transit (send it back to the shop).
      if (status === OrderStatus.SHIPPED || status === OrderStatus.DELIVERING) {
        actions.push("return");
      }
      // Update COD / receiver: only while the waybill is still editable, i.e.
      // before the parcel is picked up. GHN rejects edits once in active
      // delivery; we surface that as an error rather than pre-blocking here.
      if (
        status === OrderStatus.PENDING ||
        status === OrderStatus.CONFIRMED ||
        status === OrderStatus.PROCESSING
      ) {
        actions.push("update_cod", "update_receiver");
      }
    }
    return actions;
  }

  private async recordShippingHistory(data: {
    orderId: number;
    type: ShippingHistoryType;
    actorId: number | null;
    action: string;
    previousStatus: string | null;
    newStatus: string | null;
    ghnStatus: string | null;
    success: boolean;
    message: string | null;
    payloadSummary: ShippingPayloadSummary | null;
  }): Promise<ShippingHistory> {
    return this.shippingHistoryRepository.save(
      this.shippingHistoryRepository.create(data),
    );
  }

  private async tryRecordShippingHistory(data: {
    orderId: number;
    type: ShippingHistoryType;
    actorId: number | null;
    action: string;
    previousStatus: string | null;
    newStatus: string | null;
    ghnStatus: string | null;
    success: boolean;
    message: string | null;
    payloadSummary: ShippingPayloadSummary | null;
  }): Promise<ShippingHistory | null> {
    try {
      return await this.recordShippingHistory(data);
    } catch (error) {
      this.logger.warn(
        `[GHN] Failed to record shipping history for order ${data.orderId}: ${this.toErrorMessage(error)}`,
      );
      return null;
    }
  }

  private toErrorMessage(error: unknown): string {
    if (error instanceof Error) {
      return error.message.slice(0, 500);
    }
    return String(error).slice(0, 500);
  }

  async getOrderById(orderId: number): Promise<Order | null> {
    return this.orderRepository.findOne({
      where: { id: orderId },
      relations: ["items"],
    });
  }

  /**
   * PUBID-01 — resolve an order id received over TCP to the numeric PK.
   * The gateway forwards the opaque public id (`ord_...`); internal callers
   * (notification consumers, RMQ handlers) still send the numeric id. Unknown
   * public id → 404, same as a missing numeric order downstream.
   */
  async resolveOrderId(orderId: number | string): Promise<number> {
    if (typeof orderId === "number") {
      return orderId;
    }
    if (!isPublicId(PUBLIC_ID_PREFIXES.ORDER, orderId)) {
      throw new NotFoundException(ORDER_MESSAGE.NOT_FOUND(orderId));
    }
    const order = await this.orderRepository.findOne({
      where: { publicId: orderId },
      select: { id: true },
    });
    if (!order) {
      throw new NotFoundException(ORDER_MESSAGE.NOT_FOUND(orderId));
    }
    return order.id;
  }

  async getOrderPublicIdsByIds(
    orderIds: number[],
  ): Promise<{ id: number; publicId: string | null }[]> {
    if (orderIds.length === 0) {
      return [];
    }
    return this.orderRepository.find({
      where: { id: In(orderIds) },
      select: { id: true, publicId: true },
    });
  }

  async updateOrderStatus(
    orderId: number,
    status: OrderStatus,
    fromStatus: OrderStatus | null,
  ): Promise<void> {
    await this.orderRepository.update({ id: orderId }, { status });
    this.logger.log(`[ORDERS] Order ${orderId} status updated to ${status}`);
    await this.recordStatusTransition(orderId, fromStatus, status);
  }

  /**
   * ORDER-TIMELINE-01 — persist one committed status change for the buyer
   * timeline. Best-effort on purpose: the transition is already committed, so a
   * failed insert is logged and swallowed — it must never fail the status
   * change it describes. Called only after the status write has landed.
   */
  private async recordStatusTransition(
    orderId: number,
    fromStatus: OrderStatus | null,
    toStatus: OrderStatus,
  ): Promise<void> {
    if (fromStatus === toStatus) {
      return;
    }
    try {
      await this.statusHistoryRepository.insert({
        orderId,
        fromStatus,
        toStatus,
      });
    } catch (error: unknown) {
      this.logger.warn(
        `[ORDERS] Order ${orderId} status history ${fromStatus ?? "-"} -> ${toStatus} not recorded: ${this.toErrorMessage(error)}`,
      );
    }
  }

  /**
   * Stamp the moment money was actually collected (ORD-GUARD-01). Conditional on
   * paid_at IS NULL so a replayed payment_completed — or the COD path stamping
   * locally and then hearing its own fanout event — never rewrites the original
   * timestamp. This column is what the seller transitions read; it is the only
   * payment fact orders owns, since payments lives on the other node.
   */
  private async markOrderPaid(orderId: number): Promise<Date | null> {
    const paidAt = new Date();
    const result = await this.orderRepository.update(
      { id: orderId, paidAt: IsNull() },
      { paidAt },
    );
    if (result.affected !== 1) {
      return null;
    }
    this.logger.log(`[ORDERS] Order ${orderId} marked paid`);
    return paidAt;
  }

  async handlePaymentCompleted(orderId: number): Promise<void> {
    const order = await this.orderRepository.findOne({
      where: { id: orderId },
      relations: ["items"],
    });

    if (!order) {
      this.logger.warn(
        `[ORDERS] payment_completed: order ${orderId} not found`,
      );
      throw new NotFoundException(ORDER_MESSAGE.NOT_FOUND(orderId));
    }

    // Before any early return: this event means the money is in, whatever the
    // method and whatever the order does next.
    await this.markOrderPaid(orderId);

    // COD orders: payment_completed is emitted by GHN webhook on delivery,
    // status is already COMPLETED at that point — nothing to do here
    if (order.paymentMethod === PaymentMethod.COD) {
      this.logger.log(
        `[ORDERS] payment_completed: COD order ${orderId} already processed by GHN webhook`,
      );
      return;
    }

    const currentStatus = order.status ?? OrderStatus.PENDING;
    if (
      currentStatus !== OrderStatus.PENDING &&
      currentStatus !== OrderStatus.CONFIRMED
    ) {
      this.logger.log(
        `[ORDERS] payment_completed: order ${orderId} is already ${currentStatus} — skipping GHN creation`,
      );
      return;
    }

    const claimResult = await this.orderRepository.update(
      { id: order.id, status: currentStatus, ghnOrderCode: IsNull() },
      { status: OrderStatus.PROCESSING },
    );
    if (claimResult.affected !== 1) {
      this.logger.log(
        `[ORDERS] payment_completed: order ${orderId} was already claimed — skipping GHN creation`,
      );
      return;
    }
    await this.recordStatusTransition(
      order.id,
      currentStatus,
      OrderStatus.PROCESSING,
    );

    // ZaloPay/VNPay: create GHN shipping order (codAmount = null → 0 in GHN payload)
    try {
      const ghnCode = await this.createAndPersistWaybill(order);
      this.logger.log(`[ORDERS] GHN order created for ${orderId}: ${ghnCode}`);
    } catch (err) {
      this.logger.error(
        `[ORDERS] GHN createShippingOrder failed for order ${orderId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async cancelOrder(
    orderId: number,
    callerId: number,
    callerRole: string,
  ): Promise<Order> {
    const order = await this.getOrderById(orderId);
    if (!order) {
      throw new NotFoundException(ORDER_MESSAGE.NOT_FOUND(orderId));
    }

    if (
      order.status !== OrderStatus.PENDING &&
      order.status !== OrderStatus.CONFIRMED &&
      order.status !== OrderStatus.PROCESSING
    ) {
      throw new BadRequestException(ORDER_MESSAGE.CANNOT_CANCEL);
    }

    if (callerRole !== "admin" && Number(order.userId) !== callerId) {
      throw new ForbiddenException(ORDER_MESSAGE.CANCEL_FORBIDDEN);
    }

    await this.finalizeCancellation(order);

    this.logger.log(`[ORDERS] Order ${orderId} canceled by user ${callerId}`);
    return order;
  }

  /**
   * ACCOUNT-DELETE-01: cancels every order the deleted account is party to —
   * as buyer OR seller — that `cancelOrder` itself would accept. SHIPPED /
   * DELIVERING / RETURN_REQUESTED are left to finish (the parcel is already
   * moving; a return stays admin-reviewable). Sequential and fail-fast: an
   * error aborts the deletion before the user row is scrubbed, and a retry
   * only sees the orders that are still open.
   */
  async cancelOpenOrdersForUser(
    userId: number,
  ): Promise<{ canceledOrderCount: number }> {
    const cancelableStatuses = In([
      OrderStatus.PENDING,
      OrderStatus.CONFIRMED,
      OrderStatus.PROCESSING,
    ]);
    const openOrders = await this.orderRepository.find({
      where: [
        { userId, status: cancelableStatuses },
        { sellerId: userId, status: cancelableStatuses },
      ],
      relations: ["items"],
    });

    for (const order of openOrders) {
      await this.finalizeCancellation(order);
    }

    this.logger.log(
      `[ORDERS] Account deletion of user ${userId} canceled ${openOrders.length} open order(s)`,
    );
    return { canceledOrderCount: openOrders.length };
  }

  /**
   * Cancellation side effects shared by the user-facing cancel endpoint and the
   * stale-reservation sweeper: flip the order to CANCELED, release reserved
   * stock (idempotent via reservationKey), cancel any GHN shipping order, and
   * publish the cancel event. Callers are responsible for status/permission
   * checks before invoking this.
   */
  private async finalizeCancellation(order: Order): Promise<void> {
    await this.updateOrderStatus(
      order.id,
      OrderStatus.CANCELED,
      order.status ?? null,
    );
    order.status = OrderStatus.CANCELED;
    // Not throwing (SWEEP-1005-01): the order is already CANCELED, so a throw
    // here would skip the voucher give-back, the GHN cancel and order_canceled
    // for good — a retry is a 400 and the sweeper never re-selects a CANCELED
    // order. The inventory order_canceled consumer re-releases idempotently by
    // reservationKey, so it is the retry for a line that failed here.
    await this.releaseReservedItems(order.items, order.reservationKey);
    await this.releaseVoucherRedemption(order);

    // Push the cancel to GHN so the shipping order stops too. Detached on
    // purpose: the local cancel is already committed at this point, so awaiting
    // a slow GHN call only risks blowing the caller's TCP budget and reporting a
    // failure for work that succeeded. Same best-effort shape as the waybill
    // create leg.
    if (order.ghnOrderCode) {
      void this.cancelShippingOrderBestEffort(order.id, order.ghnOrderCode);
    }

    this.publishOrderCanceledEvent(order);
  }

  /**
   * Fire-and-forget GHN cancel. Never rejects — a `void`-invoked promise that
   * rejects would surface as an unhandled rejection and kill the process.
   *
   * Retried once because nothing is waiting on it: the GHN client now times out
   * at 5s, so without a second attempt a slow-but-alive GHN would leave a live
   * waybill on a canceled order. Exhausting both attempts is logged and left to
   * the admin GHN cancel endpoint.
   */
  private async cancelShippingOrderBestEffort(
    orderId: number,
    ghnOrderCode: string,
  ): Promise<void> {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await this.ghnService.cancelShippingOrder(ghnOrderCode);
        this.logger.log(
          `[ORDERS] GHN shipping order ${ghnOrderCode} canceled for order ${orderId}`,
        );
        return;
      } catch (err) {
        this.logger.error(
          `[ORDERS] GHN cancel attempt ${attempt}/2 failed for ${ghnOrderCode}: ${String(err)}`,
        );
      }
    }
  }

  /**
   * Cancellation triggered by GHN itself (a `cancel`/`return*` shipping status
   * pulled via webhook or manual sync). The order row is already flipped to
   * CANCELED by the conditional update in `applyGhnStatus`, so this only runs
   * the side effects: release the reserved stock (idempotent via
   * reservationKey) and announce the cancellation. Unlike `finalizeCancellation`
   * it must NOT push the cancel back to GHN — GHN is the originator here.
   */
  private async finalizeGhnCancellation(order: Order): Promise<void> {
    // Non-throwing for the same reason as finalizeCancellation (SWEEP-1005-01).
    await this.releaseReservedItems(order.items, order.reservationKey);
    await this.releaseVoucherRedemption(order);
    this.publishOrderCanceledEvent(order);
  }

  /**
   * Publishes ORDER_CANCELED_EVENT so downstream services (inventory, rewards)
   * can react. Shared by the user/sweeper cancel flow and the GHN-driven cancel.
   */
  private publishOrderCanceledEvent(order: Order): void {
    if (this.fanoutChannel && this.isFanoutChannelLive()) {
      this.fanoutChannel.publish(
        EXCHANGE.ORDERS_EXCHANGE,
        EVENT.ORDER_CANCELED_EVENT,
        Buffer.from(
          JSON.stringify({
            data: {
              orderId: order.id,
              reservationKey: order.reservationKey,
              items: order.items,
            },
            pattern: EVENT.ORDER_CANCELED_EVENT,
          }),
        ),
      );
    } else {
      this.logger.warn(
        `[ORDERS] RMQ channel unavailable — ${EVENT.ORDER_CANCELED_EVENT} event not published for order ${order.id}`,
      );
    }
  }

  /**
   * Default window (hours) after which an order still holding reserved stock
   * but with no GHN shipping code is considered abandoned/stuck and swept.
   */
  private readonly staleReservationTtlHours =
    Number(process.env.ORDER_STALE_RESERVATION_TTL_HOURS) || 24;

  private isSweepingStaleReservations = false;

  /**
   * Reclaims stock leaked by orders that can never reach GHN "delivered":
   * online-payment orders abandoned before payment, COD orders a seller never
   * confirmed, and orders whose GHN creation failed (ghn_order_code stays
   * null). Orders already handed to GHN (ghn_order_code set) are never swept —
   * their terminal state is driven by the delivery webhook. Reuses the
   * idempotent cancel flow so a swept order releases its reservation exactly
   * once.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async sweepStaleReservations(): Promise<void> {
    if (this.isSweepingStaleReservations) {
      this.logger.warn(
        "[ORDERS] Stale-reservation sweep already running — skipping this tick",
      );
      return;
    }
    this.isSweepingStaleReservations = true;
    try {
      const cutoff = new Date(
        Date.now() - this.staleReservationTtlHours * 60 * 60 * 1000,
      );
      const staleOrders = await this.orderRepository.find({
        where: {
          status: In([
            OrderStatus.PENDING,
            OrderStatus.CONFIRMED,
            OrderStatus.PROCESSING,
          ]),
          ghnOrderCode: IsNull(),
          createdAt: LessThan(cutoff),
        },
        relations: ["items"],
        order: { id: "ASC" },
        // Bounded per tick: each sweep costs an inventory release (TCP) plus a
        // cancel event (RMQ) per order, so an accumulated backlog must drain
        // over several hours instead of firing as one burst against the
        // connection-capped databases. Runs hourly, so the backlog still
        // clears quickly.
        take: ORDER_STALE_SWEEP_BATCH_SIZE,
      });

      if (staleOrders.length === 0) return;

      this.logger.log(
        `[ORDERS] Sweeping ${staleOrders.length} stale order(s) older than ${this.staleReservationTtlHours}h`,
      );

      let swept = 0;
      for (const order of staleOrders) {
        try {
          await this.finalizeCancellation(order);
          swept += 1;
          this.logger.log(
            `[ORDERS] Stale order ${order.id} canceled and stock released`,
          );
        } catch (err) {
          this.logger.error(
            `[ORDERS] Failed to sweep stale order ${order.id}: ${String(err)}`,
          );
        }
      }
      this.logger.log(
        `[ORDERS] Stale-reservation sweep released ${swept}/${staleOrders.length} order(s)`,
      );
    } catch (err) {
      this.logger.error(
        `[ORDERS] Stale-reservation sweep failed: ${String(err)}`,
      );
    } finally {
      this.isSweepingStaleReservations = false;
    }
  }

  async handleGhnWebhook(
    ghnOrderCode: string,
    ghnStatus: string,
  ): Promise<void> {
    const order = await this.orderRepository.findOne({
      where: { ghnOrderCode },
      relations: ["items"],
    });

    if (!order) {
      this.logger.warn(
        `[GHN] Order not found for ghn_order_code: ${ghnOrderCode}`,
      );
      return;
    }

    const result = await this.applyGhnStatus(order, ghnStatus);
    await this.tryRecordShippingHistory({
      orderId: order.id,
      type: ShippingHistoryType.WEBHOOK,
      actorId: null,
      action: "ghn_webhook",
      previousStatus: result.previousStatus ?? null,
      newStatus: result.newStatus ?? null,
      ghnStatus,
      success: true,
      message: result.message,
      payloadSummary: {
        orderCode: ghnOrderCode,
        changed: result.changed,
      },
    });
  }

  private async applyGhnStatus(
    order: Order,
    ghnStatus: string,
  ): Promise<GhnStatusApplyResult> {
    const mappedStatus = this.mapGhnStatus(ghnStatus);
    const currentStatus = order.status ?? OrderStatus.PENDING;
    if (!mappedStatus) {
      // Two very different things end up here. A status we know has no local
      // equivalent (`delivery_fail`, the in-transit legs, `lost`, ...) is an
      // answered question — say so, because this message is persisted to
      // shipping_history and read in the console timeline, where "Unhandled"
      // looked like a bug. A string we have never seen is a real gap in the
      // mapping and stays loud at warn level.
      const isKnown = isGhnStatusWithoutLocalStatus(ghnStatus);
      const message = isKnown
        ? ORDER_MESSAGE.GHN_STATUS_NO_LOCAL_STATUS(ghnStatus, currentStatus)
        : ORDER_MESSAGE.GHN_STATUS_UNHANDLED(ghnStatus);
      const logLine = `[GHN] ${message} for order ${order.publicId ?? order.id}`;
      if (isKnown) {
        this.logger.log(logLine);
        await this.notifyFirstDeliveryFailure(order, ghnStatus);
      } else {
        this.logger.warn(logLine);
      }
      return {
        previousStatus: currentStatus,
        newStatus: currentStatus,
        changed: false,
        message,
      };
    }

    if (
      currentStatus === OrderStatus.CANCELED ||
      currentStatus === OrderStatus.COMPLETED
    ) {
      // PUBID: this message is persisted to shipping_history and rendered in
      // the console timeline, so it must name the order the way HTTP does.
      const message = ORDER_MESSAGE.GHN_STATUS_TERMINAL_IGNORED(
        ghnStatus,
        order.publicId ?? String(order.id),
        currentStatus,
      );
      this.logger.warn(`[GHN] ${message}`);
      return {
        previousStatus: currentStatus,
        newStatus: currentStatus,
        changed: false,
        message,
      };
    }

    const statusRank: Record<OrderStatus, number> = {
      [OrderStatus.PENDING]: 0,
      [OrderStatus.CONFIRMED]: 1,
      [OrderStatus.PROCESSING]: 2,
      [OrderStatus.SHIPPED]: 3,
      [OrderStatus.DELIVERING]: 4,
      [OrderStatus.COMPLETED]: 5,
      [OrderStatus.CANCELED]: 6,
      [OrderStatus.RETURN_REQUESTED]: 7,
      [OrderStatus.REFUNDED]: 8,
    };
    if (statusRank[mappedStatus] <= statusRank[currentStatus]) {
      const message = ORDER_MESSAGE.GHN_STATUS_STALE_IGNORED(
        ghnStatus,
        order.publicId ?? String(order.id),
        currentStatus,
      );
      this.logger.log(`[GHN] ${message}`);
      return {
        previousStatus: currentStatus,
        newStatus: currentStatus,
        changed: false,
        message,
      };
    }

    const updateResult = await this.orderRepository.update(
      { id: order.id, status: currentStatus },
      { status: mappedStatus },
    );
    if (updateResult.affected !== 1) {
      const message = ORDER_MESSAGE.GHN_STATUS_CONCURRENT_SKIPPED(
        order.publicId ?? String(order.id),
        ghnStatus,
      );
      this.logger.log(`[GHN] ${message}`);
      return {
        previousStatus: currentStatus,
        newStatus: currentStatus,
        changed: false,
        message,
      };
    }

    order.status = mappedStatus;
    this.logger.log(
      `[GHN] Order ${order.id} status updated to ${mappedStatus}`,
    );
    await this.recordStatusTransition(order.id, currentStatus, mappedStatus);
    if (mappedStatus === OrderStatus.COMPLETED) {
      await this.finalizeOrderCompletion(order);
    } else if (mappedStatus === OrderStatus.CANCELED) {
      await this.finalizeGhnCancellation(order);
    }
    if (mappedStatus !== OrderStatus.CANCELED) {
      // finalizeGhnCancellation publishes order_canceled itself — publishing
      // here too would notify the buyer twice for the same move.
      this.publishOrderStatusChangedEvent(order, currentStatus);
    }

    return {
      previousStatus: currentStatus,
      newStatus: mappedStatus,
      changed: true,
      message: ORDER_MESSAGE.STATUS_UPDATED(mappedStatus),
    };
  }

  private mapGhnStatus(ghnStatus: string): OrderStatus | null {
    const normalized = ghnStatus.toLowerCase();
    if (normalized === "picking" || normalized === "picked") {
      return OrderStatus.SHIPPED;
    }
    if (normalized === "delivering") {
      return OrderStatus.DELIVERING;
    }
    if (normalized === "delivered") {
      return OrderStatus.COMPLETED;
    }
    // GHN cancel (cancel / cancelled) + the whole return family
    // (waiting_to_return, return, return_transporting, return_sorting,
    // returning, return_fail, returned) all mean the buyer will not receive the
    // parcel → cancel locally and release the reserved stock.
    if (normalized.includes("cancel") || normalized.includes("return")) {
      return OrderStatus.CANCELED;
    }
    // Everything else keeps the local status. The recognised ones are listed in
    // GHN_STATUSES_WITHOUT_LOCAL_STATUS with the reason each has no local
    // equivalent — `delivery_fail` in particular is a failed ATTEMPT, and GHN
    // retries before moving to the return family (GHN-FAIL-01, 2026-08-16).
    return null;
  }

  /**
   * Side effects that must run exactly once when an order reaches COMPLETED:
   * consume the stock reserved at creation and, for COD orders, emit
   * payment_completed. Callers must transition the order row to COMPLETED via a
   * conditional update first, so this runs at most once per order — whether the
   * transition was driven by the GHN delivery webhook or a seller action.
   */
  private async finalizeOrderCompletion(order: Order): Promise<void> {
    const unconsumedProductIds = await this.transitionReservedItems(
      INVENTORY_MESSAGE_PATTERNS.INVENTORY_CONSUME_RESERVED_STOCK_MANY,
      order.items,
      order.reservationKey,
    );
    if (unconsumedProductIds.length > 0) {
      this.logger.warn(
        `[ORDERS] Consume reserved stock failed for order ${order.id}, product(s) ${unconsumedProductIds.join(", ")}`,
      );
    }

    if (order.paymentMethod === PaymentMethod.COD) {
      // COD money changes hands at delivery. Stamp it here rather than relying
      // on the fanout below coming back to us — the channel can be unavailable,
      // and paid_at must not depend on RMQ being up.
      // Mirror onto the in-memory entity too: this same object is what the
      // seller's complete/deliver response returns, and it must not report
      // paidAt:null for an order this call just marked paid.
      order.paidAt = (await this.markOrderPaid(order.id)) ?? order.paidAt;
      if (this.fanoutChannel && this.isFanoutChannelLive()) {
        this.fanoutChannel.publish(
          EXCHANGE.PAYMENTS_EXCHANGE,
          EVENT.PAYMENT_COMPLETED_EVENT,
          Buffer.from(
            JSON.stringify({
              data: { orderId: order.id, amount: order.total },
              pattern: EVENT.PAYMENT_COMPLETED_EVENT,
            }),
          ),
        );
      } else {
        this.logger.warn(
          `[ORDERS] RMQ channel unavailable — ${EVENT.PAYMENT_COMPLETED_EVENT} event not published for order ${order.id}`,
        );
      }
      this.logger.log(
        `[ORDERS] payment_completed emitted for COD order ${order.id}`,
      );
    }
  }

  async verifyUserPurchasedProduct(
    userId: number,
    productId: number,
  ): Promise<{ valid: boolean; orderId: number }> {
    const order = await this.orderRepository
      .createQueryBuilder("order")
      .innerJoin("order.items", "item")
      .where(
        "order.userId = :userId AND order.status = :status AND item.productId = :productId",
        { userId, status: OrderStatus.COMPLETED, productId },
      )
      .select(["order.id"])
      .getOne();

    if (!order) {
      throw new NotFoundException(ORDER_MESSAGE.PRODUCT_NOT_PURCHASED);
    }

    return { valid: true, orderId: order.id };
  }

  /**
   * REVIEW-VERIFIED-01 — which of `userIds` hold a COMPLETED order containing
   * `productId`: the same rule `verifyUserPurchasedProduct` gates review
   * creation on, resolved for a whole review page in one IN query.
   */
  async findVerifiedPurchasers(
    productId: number,
    userIds: number[],
  ): Promise<number[]> {
    if (userIds.length === 0) {
      return [];
    }
    const rows = await this.orderRepository
      .createQueryBuilder("order")
      .innerJoin("order.items", "item")
      .select("DISTINCT order.userId", "userId")
      .where("order.status = :status", { status: OrderStatus.COMPLETED })
      .andWhere("item.productId = :productId", { productId })
      .andWhere("order.userId IN (:...userIds)", { userIds })
      .getRawMany<{ userId: number | string }>();
    return rows.map((row) => Number(row.userId));
  }

  async generateInvoice(
    orderId: number,
    requestingUserId: number,
    requestingUserRole = "user",
  ): Promise<Buffer> {
    const order = await this.orderRepository.findOne({
      where: { id: orderId },
      relations: ["items"],
    });
    if (!order) {
      throw new NotFoundException(ORDER_MESSAGE.NOT_FOUND(orderId));
    }
    // Buyer (owner), the order's seller, or an admin may download the invoice.
    const isOwner = Number(order.userId) === requestingUserId;
    const isSeller = Number(order.sellerId) === requestingUserId;
    const isAdmin = requestingUserRole === "admin";
    if (!isOwner && !isSeller && !isAdmin) {
      throw new ForbiddenException(ORDER_MESSAGE.ACCESS_DENIED);
    }
    const buyerProfile = await this.fetchInvoiceParty(Number(order.userId));
    const seller = await this.fetchInvoiceParty(Number(order.sellerId));
    const buyer: InvoiceParty = buyerProfile ?? {
      name: null,
      username: `#${order.userId}`,
      email: null,
    };
    return generateInvoicePdf({
      order: {
        id: order.id,
        status: order.status,
        total: order.total,
        shippingFee: order.shippingFee,
        discountAmount: order.discountAmount,
        voucherCode: formatOrderVoucherCodes(order),
        codAmount: order.codAmount,
        paymentMethod: order.paymentMethod,
        shippingAddress: order.shippingAddress,
        createdAt: order.createdAt,
        items: order.items.map((item) => ({
          productId: Number(item.productId),
          productName: item.productName,
          skuLabel: item.skuLabel,
          quantity: item.quantity,
          price: item.price,
        })),
      },
      buyer,
      seller,
    });
  }

  /** Fetch a user profile for the invoice; null if the account is missing. */
  private async fetchInvoiceParty(
    userId: number,
  ): Promise<InvoiceParty | null> {
    const profile = await firstValueFrom(
      this.userClient
        .send<{
          id: number;
          username: string;
          email: string | null;
          name: string | null;
        } | null>(
          { cmd: USER_MESSAGE_PATTERN.GET_USER_INFO },
          { userId, includeEmail: true },
        )
        .pipe(
          timeout(10000),
          catchError((e: unknown) => throwError(() => e)),
        ),
    );
    if (!profile) {
      return null;
    }
    return {
      name: profile.name,
      username: profile.username,
      email: profile.email,
    };
  }

  private async getSellerProductIds(sellerId: number): Promise<number[]> {
    return firstValueFrom(
      this.productClient
        .send<
          number[]
        >(PRODUCT_MESSAGE_PATTERNS.GET_PRODUCT_IDS_BY_SELLER, sellerId)
        .pipe(timeout(10000)),
    );
  }

  /**
   * Given a list of SKU ids, return the subset that is referenced by at least
   * one order item or cart item. Used by the product service to protect SKUs
   * from destructive deletion during a product edit (P0-05).
   */
  async findReferencedSkuIds(skuIds: number[]): Promise<number[]> {
    if (!skuIds || skuIds.length === 0) {
      return [];
    }
    const manager = this.orderItemRepository.manager;
    const [orderItems, cartItems] = await Promise.all([
      manager.find(OrderItem, {
        where: { skuId: In(skuIds) },
        select: ["skuId"],
      }),
      manager.find(CartItem, {
        where: { skuId: In(skuIds) },
        select: ["skuId"],
      }),
    ]);
    const referenced = new Set<number>();
    for (const item of orderItems) {
      if (item.skuId != null) {
        referenced.add(item.skuId);
      }
    }
    for (const item of cartItems) {
      if (item.skuId != null) {
        referenced.add(item.skuId);
      }
    }
    return [...referenced];
  }

  private async verifySellerOwnsOrder(
    orderId: number,
    productIds: number[],
  ): Promise<boolean> {
    const count = await this.orderItemRepository.count({
      where: { orderId, productId: In(productIds) },
    });
    return count > 0;
  }

  async getOrdersBySeller(
    sellerId: number,
    page: number,
    limit: number,
    status?: OrderStatus,
    q?: string,
  ): Promise<PaginatedResponse<Order>> {
    const productIds = await this.getSellerProductIds(sellerId);
    if (productIds.length === 0) {
      return PaginatedResponse.of([], 0, page, limit);
    }
    const searchPattern = toContainsLikePattern(q);

    // Items are attached after paging (attachOrderItems) so the seller list
    // carries the same rows the buyer list does — the gateway enriches them
    // with product images and SKU labels. Joining them here instead made
    // TypeORM page through a DISTINCT join. Newest first, like the buyer and
    // admin lists; before 2026-11-28 there was no ORDER BY and paging was
    // unstable.
    const qb = this.orderRepository
      .createQueryBuilder("order")
      .orderBy("order.createdAt", "DESC")
      .addOrderBy("order.id", "DESC")
      .where(
        `order.id IN (SELECT DISTINCT order_id FROM order_items WHERE product_id IN (:...productIds))`,
        { productIds },
      );

    if (status) {
      qb.andWhere("order.status = :status", { status });
    }

    // LIST-SEARCH-01: order code, or the recipient's name/phone/address held
    // in the `name|phone|address` snapshot. The buyer's username lives in the
    // user service and is not searched.
    if (searchPattern) {
      qb.andWhere(
        new Brackets((searchQb) => {
          searchQb
            .where("order.publicId LIKE :searchPattern", { searchPattern })
            .orWhere("order.shippingAddress LIKE :searchPattern", {
              searchPattern,
            });
        }),
      );
    }

    const [data, total] = await qb
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    return PaginatedResponse.of(
      await this.attachOrderItems(data),
      total,
      page,
      limit,
    );
  }

  /**
   * EXPORT-CSV-01 — render the seller's own order ITEMS over a bounded window
   * as a CSV file.
   *
   * `order_items` already snapshots `sellerId`, `productName`,
   * `productPublicId`, `skuLabel`, `price` and `quantity`, so the whole file
   * comes out of ONE join here — no product-service enrichment, no N+1, and the
   * gateway does not touch its own enrichment path for this route.
   *
   * Deliberately synchronous with a hard cap rather than an async job: at this
   * catalog size a job table + worker + storage + poll endpoint is ~5x the work
   * for the same file. The whole document is buffered in memory (~1.2 MB at the
   * cap) instead of streamed, because once `res.write()` fires the response is
   * committed — a failure halfway can no longer become a 4xx, and the client
   * silently receives a truncated file that opens fine. That is the worst
   * failure mode a CSV export has.
   */
  async exportSellerOrdersCsv(query: SellerOrdersExportQuery): Promise<Buffer> {
    const scope: OrderExportScope = { ...query, sellerId: query.sellerId };
    const { fromDate, toDate } = await this.assertOrderExportWithinCaps(scope, {
      maxWindowDays: EXPORT_MAX_WINDOW_DAYS,
      maxRows: EXPORT_MAX_ROWS,
    });
    return this.renderOrderExportCsv(scope, fromDate, toDate, false);
  }

  /**
   * EXPORT-CSV-01 T4 — the same file across every seller (or one, when the
   * admin filters), with `sellerId` (`usr_…`) and `sellerUsername` appended.
   * Same sync caps as the seller route: a wider window is the async job's (T5).
   */
  async exportAdminOrdersCsv(query: AdminOrdersExportQuery): Promise<Buffer> {
    const scope: OrderExportScope = {
      ...query,
      sellerId: query.sellerId ?? null,
    };
    const { fromDate, toDate } = await this.assertOrderExportWithinCaps(scope, {
      maxWindowDays: EXPORT_MAX_WINDOW_DAYS,
      maxRows: EXPORT_MAX_ROWS,
    });
    return this.renderOrderExportCsv(scope, fromDate, toDate, true);
  }

  /**
   * Window check, then COUNT — both BEFORE any row is fetched, so an oversized
   * request is a cheap 400. Public because the async job (T5) validates at
   * create time with its own, wider caps.
   */
  async assertOrderExportWithinCaps(
    scope: OrderExportScope,
    caps: OrderExportCaps,
  ): Promise<{ fromDate: Date; toDate: Date; rowCount: number }> {
    const { fromDate, toDate } = this.resolveAnalyticsRange(
      scope.from,
      scope.to,
    );
    const windowDays = Math.ceil(
      (toDate.getTime() - fromDate.getTime()) / ONE_DAY_MS,
    );
    if (windowDays > caps.maxWindowDays) {
      throw new BadRequestException(
        ORDER_MESSAGE.EXPORT_RANGE_TOO_WIDE(windowDays, caps.maxWindowDays),
      );
    }

    // COUNT first and refuse with the REAL row count: "narrow the range" with
    // no number leaves the seller guessing how much to narrow it by.
    const rowCount = await this.buildOrderExportQuery(
      scope,
      fromDate,
      toDate,
    ).getCount();
    if (rowCount > caps.maxRows) {
      throw new BadRequestException(
        ORDER_MESSAGE.EXPORT_TOO_MANY_ROWS(rowCount, caps.maxRows),
      );
    }
    return { fromDate, toDate, rowCount };
  }

  /**
   * Render the file in chunks of EXPORT_CHUNK_ROWS. `withSellerColumns` is the
   * CALLER's choice, not derived from `sellerId`: an admin filtering on one
   * seller still gets the admin layout.
   *
   * The seller columns fail CLOSED: if the user service cannot resolve the
   * sellers the whole export fails, rather than shipping numeric ids (PUBID)
   * or a file with a silently blank column.
   */
  async renderOrderExportCsv(
    scope: OrderExportScope,
    fromDate: Date,
    toDate: Date,
    withSellerColumns: boolean,
  ): Promise<Buffer> {
    const parts: string[] = [
      withSellerColumns
        ? toCsvHeader(ADMIN_EXPORT_COLUMNS)
        : toCsvHeader(SELLER_EXPORT_COLUMNS),
    ];
    // Spans chunks: an order whose items straddle a chunk boundary must still
    // get its order-level money columns on its first row ONLY.
    const seenOrderIds = new Set<number>();
    const sellerById = new Map<number, ExportSellerLabel>();

    for (let offset = 0; ; offset += EXPORT_CHUNK_ROWS) {
      const items = await this.buildOrderExportQuery(scope, fromDate, toDate)
        .offset(offset)
        .limit(EXPORT_CHUNK_ROWS)
        .getMany();
      if (items.length > 0) {
        const rows = await this.mapOrderExportRows(items, seenOrderIds);
        if (withSellerColumns) {
          await this.resolveExportSellers(items, sellerById);
          const adminRows: AdminExportRow[] = rows.map((row, index) => {
            const seller = sellerById.get(Number(items[index].sellerId));
            return {
              ...row,
              sellerId: seller?.publicId ?? "",
              sellerUsername: seller?.username ?? "",
            };
          });
          parts.push(toCsvRows(adminRows, ADMIN_EXPORT_COLUMNS));
        } else {
          parts.push(toCsvRows(rows, SELLER_EXPORT_COLUMNS));
        }
      }
      if (items.length < EXPORT_CHUNK_ROWS) {
        break;
      }
    }

    return Buffer.from(parts.join(""), "utf8");
  }

  private async mapOrderExportRows(
    items: OrderItem[],
    seenOrderIds: Set<number>,
  ): Promise<SellerExportRow[]> {
    const latestHistory = await this.findLatestShippingHistory([
      ...new Set(items.map((item) => Number(item.order.id))),
    ]);

    return items.map((item) => {
      const order = item.order;
      const orderId = Number(order.id);
      // `shippingFee` and `orderTotal` belong to the ORDER, not to the item.
      // Repeating them on every line makes a seller's SUM double-count, and
      // they will (correctly) report that as "the app computes money wrong".
      const isFirstRowOfOrder = !seenOrderIds.has(orderId);
      seenOrderIds.add(orderId);
      const [buyerName, buyerPhone] = order.shippingAddress
        .split("|")
        .map((part) => (part ?? "").trim());

      return {
        orderId: order.publicId ?? String(order.id),
        orderDate: formatExportTimestamp(order.createdAt),
        status: order.status ?? "",
        paymentMethod: order.paymentMethod,
        paidAt: formatExportTimestamp(order.paidAt),
        buyerName: buyerName || "",
        buyerPhone: buyerPhone || "",
        productId: item.productPublicId ?? String(item.productId),
        productName: item.productName,
        skuLabel: item.skuLabel,
        quantity: item.quantity,
        unitPrice: Number(item.price),
        lineTotal: Number(item.price) * item.quantity,
        shippingFee: isFirstRowOfOrder ? (order.shippingFee ?? 0) : null,
        // `?? 0` rather than passing the null through: an empty cell on a first
        // row would be indistinguishable from the deliberate blank on a
        // continuation row, so "no voucher" has to render as a real 0.
        discountAmount: isFirstRowOfOrder ? (order.discountAmount ?? 0) : null,
        voucherCode: isFirstRowOfOrder ? formatOrderVoucherCodes(order) : null,
        orderTotal: isFirstRowOfOrder ? Number(order.total) : null,
        trackingCode: order.ghnOrderCode,
        ghnStatus: latestHistory.get(orderId)?.ghnStatus ?? null,
      };
    });
  }

  /** One GET_USERS_BY_IDS per chunk, only for sellers not already resolved. */
  private async resolveExportSellers(
    items: OrderItem[],
    sellerById: Map<number, ExportSellerLabel>,
  ): Promise<void> {
    const missingSellerIds = [
      ...new Set(items.map((item) => Number(item.sellerId))),
    ].filter((sellerId) => !sellerById.has(sellerId));
    if (missingSellerIds.length === 0) {
      return;
    }
    const sellers = await firstValueFrom(
      this.userClient
        .send<
          { id: number; publicId: string | null; username: string }[]
        >({ cmd: USER_MESSAGE_PATTERN.GET_USERS_BY_IDS }, { userIds: missingSellerIds })
        .pipe(timeout(10000)),
    );
    for (const seller of sellers ?? []) {
      sellerById.set(Number(seller.id), {
        publicId: seller.publicId ?? "",
        username: seller.username,
      });
    }
  }

  /**
   * Filtered at the ITEM level on `items.seller_id`, NOT via
   * `getOrdersBySeller()`. That one resolves the seller's product ids and then
   * `leftJoinAndSelect`s *every* item of any order containing one of them —
   * harmless today because checkout splits orders per seller, but it is exactly
   * what would make `lineTotal` stop summing to this seller's revenue if orders
   * are ever un-split. `sellerId: null` drops the filter (platform-wide).
   *
   * `offset/limit` (raw SQL), not `skip/take`: item → order is many-to-one, so
   * one SQL row is one item and a plain LIMIT pages correctly.
   */
  private buildOrderExportQuery(
    scope: OrderExportScope,
    fromDate: Date,
    toDate: Date,
  ): SelectQueryBuilder<OrderItem> {
    const qb = this.orderItemRepository
      .createQueryBuilder("item")
      .innerJoinAndSelect("item.order", "order")
      .where("order.createdAt BETWEEN :fromDate AND :toDate", {
        fromDate,
        toDate,
      })
      .orderBy("order.createdAt", "ASC")
      .addOrderBy("order.id", "ASC")
      .addOrderBy("item.id", "ASC");

    if (scope.sellerId !== null) {
      qb.andWhere("item.sellerId = :sellerId", { sellerId: scope.sellerId });
    }
    if (scope.status) {
      qb.andWhere("order.status = :status", { status: scope.status });
    }
    return qb;
  }

  /**
   * A vnpay/zalopay order may not move down the fulfilment path until its money
   * has actually been collected (ORD-GUARD-01). Without this a seller could
   * confirm → ready-to-ship → … → complete an order the buyer abandoned at the
   * payment gateway, and a return on that order would then "refund" money that
   * was never taken. COD is exempt by definition — it is collected on delivery.
   */
  private assertOnlinePaymentSettled(order: Order): void {
    if (order.paymentMethod === PaymentMethod.COD || order.paidAt) {
      return;
    }
    throw new BadRequestException(
      ORDER_MESSAGE.PAYMENT_NOT_COMPLETED(order.paymentMethod),
    );
  }

  async confirmOrder(orderId: number, sellerId: number): Promise<Order> {
    const productIds = await this.getSellerProductIds(sellerId);
    const owns = await this.verifySellerOwnsOrder(orderId, productIds);
    if (!owns) {
      throw new ForbiddenException(ORDER_MESSAGE.ACCESS_DENIED);
    }

    // Items are loaded so the confirm response carries the same order shape as
    // ready-to-ship and GET /order/:id — an empty `items` array reads as "this
    // order lost its items" to a client.
    const order = await this.orderRepository.findOne({
      where: { id: orderId },
      relations: ["items"],
    });
    if (!order) {
      throw new NotFoundException(ORDER_MESSAGE.NOT_FOUND(orderId));
    }
    this.assertOnlinePaymentSettled(order);
    if (order.status !== OrderStatus.PENDING) {
      throw new BadRequestException(ORDER_MESSAGE.CANNOT_CONFIRM(order.status));
    }

    order.status = OrderStatus.CONFIRMED;
    const confirmed = await this.orderRepository.save(order);
    await this.recordStatusTransition(
      order.id,
      OrderStatus.PENDING,
      OrderStatus.CONFIRMED,
    );
    this.publishOrderStatusChangedEvent(confirmed, OrderStatus.PENDING);
    return confirmed;
  }

  async readyToShip(orderId: number, sellerId: number): Promise<Order> {
    const productIds = await this.getSellerProductIds(sellerId);
    const owns = await this.verifySellerOwnsOrder(orderId, productIds);
    if (!owns) {
      throw new ForbiddenException(ORDER_MESSAGE.ACCESS_DENIED);
    }

    const order = await this.orderRepository.findOne({
      where: { id: orderId },
      relations: ["items"],
    });
    if (!order) {
      throw new NotFoundException(ORDER_MESSAGE.NOT_FOUND(orderId));
    }
    this.assertOnlinePaymentSettled(order);
    if (order.status !== OrderStatus.CONFIRMED) {
      throw new BadRequestException(
        ORDER_MESSAGE.CANNOT_READY_TO_SHIP(order.status),
      );
    }

    // Create the GHN waybill BEFORE advancing. If GHN order creation fails
    // (GHN rejects the address → 400, GHN down/unreachable → 503), let it
    // propagate and
    // keep the order at CONFIRMED so the seller can fix the address and retry.
    // Never advance to PROCESSING without a waybill — that strands the order
    // (it would look shipped while GHN has no record and can never be synced).
    if (!order.ghnOrderCode) {
      await this.createAndPersistWaybill(order);
    }

    order.status = OrderStatus.PROCESSING;
    const processing = await this.orderRepository.save(order);
    await this.recordStatusTransition(
      order.id,
      OrderStatus.CONFIRMED,
      OrderStatus.PROCESSING,
    );
    this.publishOrderStatusChangedEvent(processing, OrderStatus.CONFIRMED);
    return processing;
  }

  /**
   * Forward transitions after PROCESSING. The GHN webhook is the driver; the
   * map exists so an admin can still advance an order by hand when the webhook
   * is unavailable. Only single-step forward moves are allowed — no skipping
   * and no backward moves. Sellers are NOT allowed here (ORD-RBAC-01) — see
   * `advanceOrderStatus`.
   */
  private static readonly ADMIN_FORWARD_TRANSITIONS: Partial<
    Record<OrderStatus, OrderStatus>
  > = {
    [OrderStatus.PROCESSING]: OrderStatus.SHIPPED,
    [OrderStatus.SHIPPED]: OrderStatus.DELIVERING,
    [OrderStatus.DELIVERING]: OrderStatus.COMPLETED,
  };

  /**
   * Owner/admin-scoped order detail with items eagerly loaded. Sellers get a
   * 403 from the buyer-facing GET /order/:id, so this dedicated path verifies
   * ownership (or admin) before returning the full order for enrichment (P1-01).
   */
  async getSellerOrderDetail(
    orderId: number,
    sellerId: number,
    isAdmin: boolean,
  ): Promise<Order> {
    const order = await this.orderRepository.findOne({
      where: { id: orderId },
      relations: ["items"],
    });
    if (!order) {
      throw new NotFoundException(ORDER_MESSAGE.NOT_FOUND(orderId));
    }
    if (!isAdmin) {
      const productIds = await this.getSellerProductIds(sellerId);
      const owns =
        productIds.length > 0 &&
        (await this.verifySellerOwnsOrder(orderId, productIds));
      if (!owns) {
        throw new ForbiddenException(ORDER_MESSAGE.ACCESS_DENIED);
      }
    }
    return order;
  }

  /**
   * Advance an order one step along the shipping lifecycle
   * (processing → shipped → delivering → completed). Admin-only: the carrier
   * reports these states, not the shop. Concurrency-safe — the status guard on
   * the UPDATE prevents a race with the GHN webhook driving the same
   * transition, so completion side effects run at most once (P1-01).
   */
  async advanceOrderStatus(
    orderId: number,
    sellerId: number,
    isAdmin: boolean,
    targetStatus: OrderStatus,
  ): Promise<Order> {
    // ORD-RBAC-01 — the seller's responsibility ends at ready-to-ship, which
    // always leaves a GHN waybill behind (see `readyToShip`). From there GHN
    // owns the status: letting the shop set it by hand makes the local order
    // disagree with the carrier, and a hand-set terminal status makes the order
    // deaf to the webhook that follows it. A stalled order is recovered from
    // the shipping console (admin GHN sync / demo-status), not by hand here.
    if (!isAdmin) {
      throw new ForbiddenException(ORDER_MESSAGE.SELLER_CANNOT_ADVANCE);
    }

    const order = await this.orderRepository.findOne({
      where: { id: orderId },
      relations: ["items"],
    });
    if (!order) {
      throw new NotFoundException(ORDER_MESSAGE.NOT_FOUND(orderId));
    }

    this.assertOnlinePaymentSettled(order);

    const currentStatus = order.status ?? OrderStatus.PENDING;
    const expected = OrdersService.ADMIN_FORWARD_TRANSITIONS[currentStatus];
    if (expected !== targetStatus) {
      throw new BadRequestException(
        ORDER_MESSAGE.INVALID_TRANSITION(currentStatus, targetStatus),
      );
    }

    const updateResult = await this.orderRepository.update(
      { id: order.id, status: currentStatus },
      { status: targetStatus },
    );
    if (updateResult.affected !== 1) {
      throw new ConflictException(ORDER_MESSAGE.CONCURRENT_UPDATE(orderId));
    }
    order.status = targetStatus;
    await this.recordStatusTransition(order.id, currentStatus, targetStatus);
    this.logger.log(
      `[ORDERS] Order ${order.id} advanced to ${targetStatus} manually by admin ${sellerId}`,
    );

    if (targetStatus === OrderStatus.COMPLETED) {
      await this.finalizeOrderCompletion(order);
    }
    // Announced after settlement so the buyer is never told "delivered" before
    // the COD payment is recorded — same ordering as the GHN webhook path.
    this.publishOrderStatusChangedEvent(order, currentStatus);
    return order;
  }

  // ----------------------------------------------------------------------------
  // F2 — Buyer-initiated return / refund request lifecycle
  // ----------------------------------------------------------------------------

  /**
   * Buyer opens a return request on an order they have received. Only orders in
   * DELIVERING or COMPLETED are eligible (goods are in the buyer's hands). The
   * order is parked at RETURN_REQUESTED and the seller is notified; the previous
   * status is captured so a rejection can restore it.
   */
  async requestReturn(
    orderId: number,
    userId: number,
    reason: string,
    imageUrls?: string[],
  ): Promise<ReturnRequestView> {
    const order = await this.orderRepository.findOne({
      where: { id: orderId },
    });
    if (!order) {
      throw new NotFoundException(ORDER_MESSAGE.NOT_FOUND(orderId));
    }
    if (Number(order.userId) !== userId) {
      throw new ForbiddenException(ORDER_MESSAGE.RETURN_FORBIDDEN);
    }
    if (
      order.status !== OrderStatus.DELIVERING &&
      order.status !== OrderStatus.COMPLETED
    ) {
      throw new BadRequestException(
        ORDER_MESSAGE.RETURN_NOT_ELIGIBLE(order.status),
      );
    }

    const existing = await this.returnRequestRepository.findOne({
      where: {
        orderId,
        status: In([
          ReturnRequestStatus.PENDING_REVIEW,
          ReturnRequestStatus.APPROVED,
        ]),
      },
    });
    if (existing) {
      throw new ConflictException(ORDER_MESSAGE.RETURN_ALREADY_ACTIVE);
    }

    const saved = await this.returnRequestRepository.save(
      this.returnRequestRepository.create({
        orderId,
        userId,
        publicId: generatePublicId(PUBLIC_ID_PREFIXES.RETURN_REQUEST),
        reason,
        // RETURN-PHOTO-01 — validated + ownership-checked at the gateway.
        imageUrls: imageUrls && imageUrls.length > 0 ? imageUrls : null,
        status: ReturnRequestStatus.PENDING_REVIEW,
        previousOrderStatus: order.status ?? null,
      }),
    );

    await this.updateOrderStatus(
      orderId,
      OrderStatus.RETURN_REQUESTED,
      order.status ?? null,
    );
    this.publishOrderReturnEvent(EVENT.ORDER_RETURN_REQUESTED_EVENT, orderId);
    this.logger.log(
      `[ORDERS] Return request ${saved.id} opened for order ${orderId} by user ${userId}`,
    );
    return { ...saved, orderPublicId: order.publicId };
  }

  /**
   * Seller (order owner) or admin reviews a pending return request. Approve →
   * the order moves to REFUNDED, stock is released, a best-effort GHN return is
   * pushed, and a refund is recorded (simulated for online, manual_pending for
   * COD). Reject → the order is restored to its pre-request status.
   */
  async reviewReturnRequest(
    requestId: number | string,
    reviewerId: number,
    reviewerRole: string,
    decision: "approve" | "reject",
    rejectReason?: string,
  ): Promise<ReturnRequestView> {
    const request = await this.returnRequestRepository.findOne({
      where:
        typeof requestId === "number"
          ? { id: requestId }
          : { publicId: requestId },
    });
    if (!request) {
      throw new NotFoundException(
        ORDER_MESSAGE.RETURN_REQUEST_NOT_FOUND(requestId),
      );
    }
    if (request.status !== ReturnRequestStatus.PENDING_REVIEW) {
      throw new BadRequestException(
        ORDER_MESSAGE.RETURN_ALREADY_REVIEWED(requestId),
      );
    }

    const order = await this.orderRepository.findOne({
      where: { id: request.orderId },
      relations: ["items"],
    });
    if (!order) {
      throw new NotFoundException(ORDER_MESSAGE.NOT_FOUND(request.orderId));
    }

    if (reviewerRole !== "admin") {
      const productIds = await this.getSellerProductIds(reviewerId);
      const owns =
        productIds.length > 0 &&
        (await this.verifySellerOwnsOrder(request.orderId, productIds));
      if (!owns) {
        throw new ForbiddenException(
          ORDER_MESSAGE.RETURN_REQUEST_ACCESS_DENIED,
        );
      }
    }

    if (decision === "approve") {
      return this.approveReturnRequest(request, order, reviewerId);
    }
    return this.rejectReturnRequest(request, order, reviewerId, rejectReason);
  }

  private async approveReturnRequest(
    request: OrderReturnRequest,
    order: Order,
    reviewerId: number,
  ): Promise<ReturnRequestView> {
    // Best-effort GHN return — non-fatal (sandbox may reject; demo records the
    // refund regardless).
    if (order.ghnOrderCode) {
      try {
        await this.ghnService.returnShippingOrder(order.ghnOrderCode);
      } catch (err) {
        this.logger.warn(
          `[ORDERS] GHN return failed for ${order.ghnOrderCode} on return approval: ${this.toErrorMessage(err)}`,
        );
      }
    }

    // Put the returned units back on the shelf. This must NOT be a reservation
    // release: a COMPLETED order has already had its reservation consumed, so a
    // release silently does nothing and the seller loses that stock forever.
    await this.restockReturnedItems(order.items, order.reservationKey);

    // Simulated refund (DEMO — no real gateway call). COD never captured money
    // through a gateway, so it is flagged for a manual/cash settlement.
    const refundAmount = Number(order.total ?? 0);
    const refundStatus =
      order.paymentMethod === PaymentMethod.COD
        ? RefundStatus.MANUAL_PENDING
        : RefundStatus.REFUNDED;

    await this.updateOrderStatus(
      order.id,
      OrderStatus.REFUNDED,
      order.status ?? null,
    );

    request.status = ReturnRequestStatus.APPROVED;
    request.reviewedBy = reviewerId;
    request.refundAmount = refundAmount;
    request.refundMethod = order.paymentMethod;
    request.refundStatus = refundStatus;
    const saved = await this.returnRequestRepository.save(request);

    this.publishOrderReturnEvent(EVENT.ORDER_RETURN_APPROVED_EVENT, order.id);
    this.logger.log(
      `[ORDERS] Return request ${request.id} approved for order ${order.id}; refund ${refundAmount} (${refundStatus})`,
    );
    return { ...saved, orderPublicId: order.publicId };
  }

  private async rejectReturnRequest(
    request: OrderReturnRequest,
    order: Order,
    reviewerId: number,
    rejectReason?: string,
  ): Promise<ReturnRequestView> {
    if (!rejectReason || rejectReason.trim().length === 0) {
      throw new BadRequestException(ORDER_MESSAGE.REJECT_REASON_REQUIRED);
    }
    const restoreStatus =
      (request.previousOrderStatus as OrderStatus | null) ??
      OrderStatus.COMPLETED;
    await this.updateOrderStatus(order.id, restoreStatus, order.status ?? null);

    request.status = ReturnRequestStatus.REJECTED;
    request.reviewedBy = reviewerId;
    request.rejectReason = rejectReason;
    const saved = await this.returnRequestRepository.save(request);

    this.publishOrderReturnEvent(EVENT.ORDER_RETURN_REJECTED_EVENT, order.id);
    this.logger.log(
      `[ORDERS] Return request ${request.id} rejected for order ${order.id}; restored to ${restoreStatus}`,
    );
    return { ...saved, orderPublicId: order.publicId };
  }

  /** Buyer's own return requests, newest first. */
  async getUserReturnRequests(
    userId: number,
    page: number,
    limit: number,
    q?: string,
  ): Promise<PaginatedResponse<ReturnRequestView>> {
    const qb = this.returnRequestRepository
      .createQueryBuilder("rr")
      .where("rr.user_id = :userId", { userId });
    this.applyReturnRequestSearch(qb, q);
    const [data, total] = await qb
      .orderBy("rr.created_at", "DESC")
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();
    const enriched = await this.attachOrderPublicIds(data);
    return PaginatedResponse.of(enriched, total, page, limit);
  }

  /**
   * LIST-SEARCH-01: `q` matches the request code (`rr_…`) or the parent
   * order's code (`ord_…`). A blank `q` adds no condition.
   */
  private applyReturnRequestSearch(
    qb: SelectQueryBuilder<OrderReturnRequest>,
    q?: string,
  ): void {
    const searchPattern = toContainsLikePattern(q);
    if (!searchPattern) {
      return;
    }
    qb.andWhere(
      new Brackets((searchQb) => {
        searchQb
          .where("rr.public_id LIKE :searchPattern", { searchPattern })
          .orWhere(
            "rr.order_id IN (SELECT id FROM orders WHERE public_id LIKE :searchPattern)",
            { searchPattern },
          );
      }),
    );
  }

  // PUBID-01 — batch-attach the parent order's public id so return-request
  // rows can deep-link to `/order/:publicId` without exposing the numeric id.
  private async attachOrderPublicIds(
    requests: OrderReturnRequest[],
  ): Promise<ReturnRequestView[]> {
    if (requests.length === 0) {
      return [];
    }
    const orderIds = [
      ...new Set(requests.map((request) => Number(request.orderId))),
    ];
    const orders = await this.orderRepository.find({
      where: { id: In(orderIds) },
      select: { id: true, publicId: true },
    });
    const publicIdByOrderId = new Map(
      orders.map((order) => [order.id, order.publicId]),
    );
    return requests.map((request) => ({
      ...request,
      orderPublicId: publicIdByOrderId.get(Number(request.orderId)) ?? null,
    }));
  }

  /**
   * Return requests a reviewer may act on: admins see all; a seller sees only
   * requests on orders containing their products.
   */
  async getManagedReturnRequests(
    sellerId: number,
    isAdmin: boolean,
    page: number,
    limit: number,
    status?: ReturnRequestStatus,
    q?: string,
  ): Promise<PaginatedResponse<ReturnRequestView>> {
    const qb = this.returnRequestRepository.createQueryBuilder("rr");
    if (!isAdmin) {
      const productIds = await this.getSellerProductIds(sellerId);
      if (productIds.length === 0) {
        return PaginatedResponse.of([], 0, page, limit);
      }
      qb.where(
        `rr.order_id IN (SELECT DISTINCT order_id FROM order_items WHERE product_id IN (:...productIds))`,
        { productIds },
      );
    }
    if (status) {
      qb.andWhere("rr.status = :status", { status });
    }
    this.applyReturnRequestSearch(qb, q);
    const [data, total] = await qb
      .orderBy("rr.created_at", "DESC")
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();
    const enriched = await this.attachOrderPublicIds(data);
    return PaginatedResponse.of(enriched, total, page, limit);
  }

  /**
   * Publishes a return-lifecycle event so the notification service can fan out a
   * push to the seller (requested) or buyer (approved/rejected). Mirrors
   * publishOrderCanceledEvent: ORDERS_EXCHANGE fanout + a `pattern` field so the
   * @EventPattern consumer can route it.
   */
  /**
   * Announce a buyer-visible lifecycle move so the notification service can tell
   * the buyer without polling. Best-effort by design: a status transition must
   * never fail because the broker is unavailable — the order state is already
   * committed and the buyer can still read it from the order detail.
   * CANCELED is deliberately NOT published here; it has its own
   * `order_canceled` event and would otherwise notify twice.
   */
  private publishOrderStatusChangedEvent(
    order: Order,
    previousStatus: OrderStatus,
  ): void {
    const eventName = EVENT.ORDER_STATUS_CHANGED_EVENT;
    if (!this.fanoutChannel || !this.isFanoutChannelLive()) {
      this.logger.warn(
        `[ORDERS] RMQ channel unavailable — ${eventName} event not published for order ${order.id}`,
      );
      return;
    }
    try {
      this.fanoutChannel.publish(
        EXCHANGE.ORDERS_EXCHANGE,
        eventName,
        Buffer.from(
          JSON.stringify({
            pattern: eventName,
            data: {
              orderId: Number(order.id),
              publicId: order.publicId ?? null,
              userId: Number(order.userId),
              sellerId: order.sellerId == null ? null : Number(order.sellerId),
              status: order.status,
              previousStatus,
            },
          }),
        ),
      );
    } catch (error) {
      this.logger.warn(
        `[ORDERS] Failed to publish ${eventName} for order ${order.id}: ${String(error)}`,
      );
    }
  }

  /**
   * GHN-FAIL-NTF-01 — tell the buyer about a failed delivery ATTEMPT, once.
   *
   * `delivery_fail` maps to no local status (GHN-FAIL-01), so there is no
   * transition to hang idempotency on the way every other order notification
   * does — and GHN retries the attempt ~3x, webhooks redeliver, and all three
   * entry points (webhook / manual sync / demo status) funnel through
   * `applyGhnStatus`. The ledger is `shipping_history`: this runs BEFORE the
   * caller writes its row, so "no delivery_fail row yet" means "first attempt".
   * Later attempts still get a history row for the console timeline; they just
   * stop pestering the buyer.
   *
   * Best-effort in both directions: the ledger read is wrapped because a webhook
   * that already did its job must not fail over a notification, and a failed
   * read stays silent rather than risking a duplicate.
   */
  private async notifyFirstDeliveryFailure(
    order: Order,
    ghnStatus: string,
  ): Promise<void> {
    if (ghnStatus.toLowerCase() !== GHN_DELIVERY_FAIL_STATUS) {
      return;
    }
    // GHN-FAIL-NTF-02: an unmapped status returns from `applyGhnStatus` BEFORE
    // the terminal guard (and before the rank check) that every mapped status
    // passes through, so this is the only place a finished order can be
    // filtered out. A canceled order can still carry a LIVE waybill — the
    // buyer-cancel path gives up after two failed GHN cancels — so the shipper
    // really does attempt a delivery that really does fail. Telling that buyer
    // "the carrier will redeliver soon" contradicts the cancellation (or the
    // refund) they already got.
    //
    // RETURN_REQUESTED is deliberately NOT here: it is reachable from
    // DELIVERING, where a redelivery is still the truth.
    //
    // Silence is the only effect — the caller still writes the history row, so
    // the console timeline keeps every attempt.
    // Defaulted the same way `applyGhnStatus` defaults it, so a row with no
    // status reads as PENDING (notifiable) in both places rather than diverging.
    if (NO_REDELIVERY_STATUSES.has(order.status ?? OrderStatus.PENDING)) {
      this.logger.log(
        `[GHN] ${GHN_DELIVERY_FAIL_STATUS} for ${order.status} order ${order.publicId ?? order.id} — buyer not notified`,
      );
      return;
    }
    try {
      const alreadyNotified = await this.shippingHistoryRepository.exist({
        where: { orderId: order.id, ghnStatus: GHN_DELIVERY_FAIL_STATUS },
      });
      if (alreadyNotified) {
        this.logger.log(
          `[GHN] Repeat ${GHN_DELIVERY_FAIL_STATUS} for order ${order.publicId ?? order.id} — buyer already notified`,
        );
        return;
      }
    } catch (error) {
      this.logger.warn(
        `[ORDERS] Delivery-failure ledger read failed for order ${order.id}: ${String(error)}`,
      );
      return;
    }
    this.publishOrderDeliveryAttemptFailedEvent(order);
  }

  /**
   * Announce a missed delivery attempt so the notification service can tell the
   * buyer in-app. Deliberately its own event rather than `order.status_changed`:
   * that payload's `status`/`previousStatus` mean `OrderStatus`, and a missed
   * attempt is not a status. Best-effort like every other publish here.
   */
  private publishOrderDeliveryAttemptFailedEvent(order: Order): void {
    const eventName = EVENT.ORDER_DELIVERY_ATTEMPT_FAILED_EVENT;
    if (!this.fanoutChannel || !this.isFanoutChannelLive()) {
      this.logger.warn(
        `[ORDERS] RMQ channel unavailable — ${eventName} event not published for order ${order.id}`,
      );
      return;
    }
    try {
      this.fanoutChannel.publish(
        EXCHANGE.ORDERS_EXCHANGE,
        eventName,
        Buffer.from(
          JSON.stringify({
            pattern: eventName,
            data: {
              orderId: Number(order.id),
              publicId: order.publicId ?? null,
              userId: Number(order.userId),
            },
          }),
        ),
      );
    } catch (error) {
      this.logger.warn(
        `[ORDERS] Failed to publish ${eventName} for order ${order.id}: ${String(error)}`,
      );
    }
  }

  private publishOrderReturnEvent(eventName: string, orderId: number): void {
    if (this.fanoutChannel && this.isFanoutChannelLive()) {
      this.fanoutChannel.publish(
        EXCHANGE.ORDERS_EXCHANGE,
        eventName,
        Buffer.from(JSON.stringify({ data: { orderId }, pattern: eventName })),
      );
    } else {
      this.logger.warn(
        `[ORDERS] RMQ channel unavailable — ${eventName} event not published for order ${orderId}`,
      );
    }
  }
}
