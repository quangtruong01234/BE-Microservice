#!/usr/bin/env node
/**
 * Bulk "load" dataset for LOCAL performance testing.
 *
 * Writes straight into the local docker MySQL (trybuy-mysql, 127.0.0.1:3306)
 * and the DEV PostgreSQL inventory_v2 (credentials read from local/nodeB/.env).
 * It deliberately bypasses the API: no product.index_changed (no Gemini embeds),
 * no notifications, no outbox rows, no GHN calls.
 *
 * Every row is tagged so it can be removed again:
 *   users     username LIKE 'load.%'
 *   products  sku LIKE 'LOAD-%'   (inventory_v2.sku the same)
 *   everything else hangs off those users/products.
 *
 * Usage (run from api/):
 *   node scripts/seed/seed-load-data.mjs               seed (refuses if load data already exists)
 *   node scripts/seed/seed-load-data.mjs --purge       remove every load row (MySQL + PG)
 *   node scripts/seed/seed-load-data.mjs --scale 0.1   10% volume (smoke)
 *
 * Volume at scale 1: 20 sellers, 2000 buyers, 10k products, 50k orders, 20k
 * reviews, 10k wishlist rows, 3k follows, 3k posts, 9k comments, 15k likes.
 * Refuses to run unless MySQL is 127.0.0.1 and holds the demo.admin row; PG
 * credentials come only from local/nodeB/.env (the DEV env), never a prod env.
 * Accounts it creates: ../.agent-local/test-accounts.md § LOCAL MySQL.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";

// Resolve drivers from api/node_modules (cwd), so the script also runs from a copy outside the repo.
const API_ROOT = process.cwd();
const requireFromApi = createRequire(resolve(API_ROOT, "package.json"));
const mysql = requireFromApi("mysql2/promise");
const pg = requireFromApi("pg");
const bcrypt = requireFromApi("bcryptjs");
const args = process.argv.slice(2);
const isPurge = args.includes("--purge");
const scaleIdx = args.indexOf("--scale");
const scale = scaleIdx >= 0 ? Number(args[scaleIdx + 1]) : 1;

const VOLUME = {
  sellers: 20,
  buyers: Math.round(2000 * scale),
  products: Math.round(10000 * scale),
  orders: Math.round(50000 * scale),
  reviews: Math.round(20000 * scale),
  wishlist: Math.round(10000 * scale),
  follows: Math.round(3000 * scale),
  posts: Math.round(3000 * scale),
  comments: Math.round(9000 * scale),
  postLikes: Math.round(15000 * scale),
};
const LOAD_PASSWORD = "DemoTryBuy!2026"; // same public local password as the demo accounts
const BATCH = 1000;

// ---------- deterministic PRNG ----------
let seedState = 20261128;
function rand() {
  seedState |= 0;
  seedState = (seedState + 0x6d2b79f5) | 0;
  let t = Math.imul(seedState ^ (seedState >>> 15), 1 | seedState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const randInt = (min, max) => min + Math.floor(rand() * (max - min + 1));
const pick = (items) => items[Math.floor(rand() * items.length)];
function weighted(entries) {
  const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
  let roll = rand() * total;
  for (const [value, weight] of entries) {
    roll -= weight;
    if (roll <= 0) return value;
  }
  return entries[entries.length - 1][0];
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
function publicId(prefix) {
  let out = "";
  while (out.length < 16) {
    for (const byte of randomBytes(32)) {
      if (byte >= 248) continue;
      out += BASE62[byte % 62];
      if (out.length === 16) break;
    }
  }
  return `${prefix}_${out}`;
}

const DAY_MS = 86_400_000;
const RANGE_START = Date.parse("2025-12-01T00:00:00Z");
const RANGE_END = Date.parse("2026-11-26T00:00:00Z"); // demo data (11-27/28) stays newest
const randomDate = (fromMs, toMs = RANGE_END) =>
  new Date(fromMs + Math.floor(rand() * Math.max(1, toMs - fromMs)));

// ---------- env ----------
function readEnv(file) {
  const envByKey = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (match) envByKey[match[1]] = match[2].replace(/^"|"$/g, "");
  }
  return envByKey;
}
const nodeBEnv = readEnv(resolve(API_ROOT, "local/nodeB/.env"));

async function connectMysql() {
  const conn = await mysql.createConnection({
    host: "127.0.0.1",
    port: 3306,
    user: "root",
    password: process.env.LOCAL_MYSQL_PASSWORD || "trybuy_local",
    database: "trybuy",
    charset: "utf8mb4",
    timezone: "Z",
  });
  // Guard: only ever the local docker MySQL with the local demo bootstrap.
  const [[server]] = await conn.query("SELECT @@hostname AS host");
  const [[demo]] = await conn.query(
    "SELECT COUNT(*) AS n FROM users WHERE username = 'demo.admin'",
  );
  if (!server || Number(demo.n) !== 1) {
    throw new Error("Refusing: this does not look like the local trybuy-mysql");
  }
  return conn;
}

async function connectPg() {
  if (
    !/aivencloud\.com$|^localhost$|^127\.0\.0\.1$/.test(nodeBEnv.PG_HOST ?? "")
  ) {
    throw new Error("Refusing: unexpected PG_HOST");
  }
  const client = new pg.Client({
    host: nodeBEnv.PG_HOST,
    port: Number(nodeBEnv.PG_PORT),
    user: nodeBEnv.PG_USERNAME,
    password: nodeBEnv.PG_PASSWORD,
    database: nodeBEnv.PG_DATABASE,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  return client;
}

async function bulkInsert(conn, table, columns, rows) {
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH);
    await conn.query(
      `INSERT INTO ${table} (${columns.map((c) => `\`${c}\``).join(",")}) VALUES ?`,
      [chunk],
    );
  }
  console.log(`  ${table}: +${rows.length}`);
}

// ---------- catalog vocabulary (tech-only marketplace) ----------
const CATALOG = {
  1: {
    // Dien thoai
    nouns: ["Điện thoại", "Smartphone"],
    lines: ["Nova", "Pixelite", "Zeta", "Orion", "Lumia X", "Vega"],
    specs: ["128GB", "256GB", "512GB", "8GB/256GB", "12GB/512GB"],
    price: [2_490_000, 32_990_000],
    weight: [180, 260],
  },
  2: {
    // Laptop
    nouns: ["Laptop", "Ultrabook", "Laptop gaming"],
    lines: ["AeroBook", "ThinkEdge", "ZenCore", "Predator Lite", "SwiftAir"],
    specs: ["i5/16GB/512GB", "i7/16GB/1TB", "Ryzen 7/32GB/1TB", "M-class/16GB"],
    price: [9_990_000, 59_990_000],
    weight: [1100, 2600],
  },
  3: {
    // PC & linh kien
    nouns: [
      "SSD NVMe",
      "RAM DDR5",
      "Card đồ họa",
      "Nguồn máy tính",
      "Mainboard",
    ],
    lines: ["Titan", "Velocity", "Fury", "Prime", "Storm"],
    specs: [
      "1TB",
      "2TB",
      "16GB 5600MHz",
      "32GB 6000MHz",
      "750W 80+ Gold",
      "B650",
    ],
    price: [690_000, 29_990_000],
    weight: [50, 1800],
  },
  4: {
    // Phu kien
    nouns: ["Sạc nhanh", "Cáp USB-C", "Pin dự phòng", "Ốp lưng", "Hub USB-C"],
    lines: ["PowerGo", "FlexLink", "VoltMax", "ShieldPro"],
    specs: ["20W", "65W", "100W", "1m", "2m", "10000mAh", "20000mAh"],
    price: [79_000, 1_490_000],
    weight: [30, 450],
  },
  5: {
    // Gaming gear
    nouns: ["Chuột gaming", "Bàn phím cơ", "Tai nghe gaming", "Lót chuột"],
    lines: ["Viper", "K-Series", "Raptor", "Spectre", "Hyperion"],
    specs: ["RGB", "Wireless", "Hot-swap", "TKL", "26000 DPI"],
    price: [190_000, 4_990_000],
    weight: [80, 1200],
  },
  6: {
    // Ban ghe setup
    nouns: ["Ghế công thái học", "Bàn nâng hạ", "Giá đỡ màn hình", "Kệ laptop"],
    lines: ["ErgoFlex", "DeskPro", "PosturePlus", "Lifty"],
    specs: ["1m2", "1m4", "Đơn", "Đôi", "Lưới"],
    price: [390_000, 12_990_000],
    weight: [1500, 30000],
  },
  7: {
    // Am thanh
    nouns: [
      "Tai nghe true wireless",
      "Loa bluetooth",
      "Soundbar",
      "Tai nghe chụp tai",
    ],
    lines: ["SoundCore", "BassWave", "Clarity", "Echo"],
    specs: ["ANC", "Hi-Res", "IPX7", "2.1", "40h pin"],
    price: [290_000, 9_990_000],
    weight: [60, 4000],
  },
  8: {
    // Thiet bi mang
    nouns: ["Router Wi-Fi 6", "Router Wi-Fi 7", "Bộ Mesh", "Switch mạng"],
    lines: ["NetLink", "AirMesh", "Archer", "SpeedPath"],
    specs: ["AX3000", "AX5400", "BE9300", "8 cổng", "Gói 3"],
    price: [390_000, 8_990_000],
    weight: [250, 1500],
  },
  9: {
    // Thiet bi thong minh
    nouns: [
      "Đồng hồ thông minh",
      "Camera an ninh",
      "Ổ cắm thông minh",
      "Robot hút bụi",
    ],
    lines: ["SmartHome", "Fitly", "GuardCam", "CleanBot"],
    specs: ["2K", "4K", "GPS", "Wi-Fi", "LiDAR"],
    price: [199_000, 14_990_000],
    weight: [40, 4500],
  },
};
const CATEGORY_IDS = Object.keys(CATALOG).map(Number);

const FIRST_NAMES = [
  "An",
  "Bình",
  "Châu",
  "Dũng",
  "Giang",
  "Hà",
  "Hải",
  "Hùng",
  "Khoa",
  "Lan",
  "Linh",
  "Minh",
  "Nam",
  "Ngọc",
  "Phúc",
  "Quân",
  "Tâm",
  "Thảo",
  "Trang",
  "Tuấn",
  "Vy",
  "Yến",
];
const LAST_NAMES = [
  "Nguyễn",
  "Trần",
  "Lê",
  "Phạm",
  "Hoàng",
  "Huỳnh",
  "Phan",
  "Vũ",
  "Võ",
  "Đặng",
  "Bùi",
  "Đỗ",
];
const REVIEW_TEXTS = [
  "Hàng đúng mô tả, giao nhanh.",
  "Đóng gói cẩn thận, dùng ổn.",
  "Giá tốt so với chất lượng.",
  "Pin hơi yếu nhưng chấp nhận được.",
  "Shop tư vấn nhiệt tình.",
  "Sản phẩm tạm ổn.",
  "Không như kỳ vọng lắm.",
  "Rất hài lòng, sẽ ủng hộ tiếp!",
  null,
  null,
];
const POST_TEXTS = [
  "Vừa lên đời setup mới, mọi người thấy sao?",
  "Review nhanh sau 2 tuần sử dụng.",
  "Có ai so sánh giúp mình hai mẫu này không?",
  "Deal hôm nay khá hời nè.",
  "Góc làm việc cuối tuần.",
  "Unbox hàng mới về!",
];
const COMMENT_TEXTS = [
  "Đẹp quá bạn ơi",
  "Giá bao nhiêu vậy?",
  "Mình cũng đang dùng, ổn lắm",
  "Link mua ở đâu thế?",
  "Setup xịn ghê",
  "Chờ review chi tiết nha",
];
const STREETS = [
  "12 Lê Lợi",
  "45 Nguyễn Huệ",
  "88 Hai Bà Trưng",
  "201 Điện Biên Phủ",
  "7 Pasteur",
];

// ---------- purge ----------
async function purge(conn, pgClient) {
  console.log("Purging load data…");
  await conn.query("DROP TABLE IF EXISTS load_u, load_p, load_o, load_post");
  const [[counts]] = await conn.query(
    "SELECT (SELECT COUNT(*) FROM users WHERE username LIKE 'load.%') AS users, (SELECT COUNT(*) FROM products WHERE sku LIKE 'LOAD-%') AS products",
  );
  console.log(
    `  found ${counts.users} load users, ${counts.products} load products`,
  );
  await conn.query(
    "CREATE TABLE load_u (id INT PRIMARY KEY) SELECT id FROM users WHERE username LIKE 'load.%'",
  );
  await conn.query(
    "CREATE TABLE load_p (id BIGINT PRIMARY KEY) SELECT id FROM products WHERE sku LIKE 'LOAD-%'",
  );
  await conn.query(
    "CREATE TABLE load_o (id INT PRIMARY KEY) SELECT id FROM orders WHERE user_id IN (SELECT id FROM load_u) OR seller_id IN (SELECT id FROM load_u)",
  );
  await conn.query(
    "CREATE TABLE load_post (id INT PRIMARY KEY) SELECT id FROM posts WHERE user_id IN (SELECT id FROM load_u) OR product_id IN (SELECT id FROM load_p)",
  );
  const statements = [
    "DELETE FROM order_status_history WHERE order_id IN (SELECT id FROM load_o)",
    "DELETE FROM shipping_history WHERE order_id IN (SELECT id FROM load_o)",
    "DELETE FROM order_return_requests WHERE order_id IN (SELECT id FROM load_o)",
    "DELETE FROM voucher_redemptions WHERE order_id IN (SELECT id FROM load_o)",
    "DELETE FROM order_items WHERE order_id IN (SELECT id FROM load_o)",
    "DELETE FROM orders WHERE id IN (SELECT id FROM load_o)",
    "DELETE FROM post_likes WHERE post_id IN (SELECT id FROM load_post) OR user_id IN (SELECT id FROM load_u)",
    "UPDATE comments SET parentId = NULL WHERE post_id IN (SELECT id FROM load_post) OR user_id IN (SELECT id FROM load_u)",
    "DELETE FROM comments WHERE post_id IN (SELECT id FROM load_post) OR user_id IN (SELECT id FROM load_u)",
    "DELETE FROM post_reports WHERE post_id IN (SELECT id FROM load_post)",
    "DELETE FROM posts WHERE id IN (SELECT id FROM load_post)",
    "DELETE FROM product_reviews WHERE product_id IN (SELECT id FROM load_p) OR user_id IN (SELECT id FROM load_u)",
    "DELETE FROM wishlist_items WHERE product_id IN (SELECT id FROM load_p) OR user_id IN (SELECT id FROM load_u)",
    "DELETE FROM cart_items WHERE product_id IN (SELECT id FROM load_p)",
    "DELETE FROM follows WHERE follower_id IN (SELECT id FROM load_u) OR following_id IN (SELECT id FROM load_u)",
    "DELETE FROM notifications WHERE user_id IN (SELECT id FROM load_u)",
    "DELETE FROM product_categories WHERE product_id IN (SELECT id FROM load_p)",
    "DELETE FROM products WHERE id IN (SELECT id FROM load_p)",
    "DELETE FROM user_addresses WHERE user_id IN (SELECT id FROM load_u)",
    "DELETE FROM carts WHERE user_id IN (SELECT id FROM load_u)",
    "DELETE FROM users WHERE id IN (SELECT id FROM load_u)",
  ];
  for (const sql of statements) {
    try {
      const [res] = await conn.query(sql);
      if (res.affectedRows)
        console.log(`  ${sql.split(" WHERE")[0]}: -${res.affectedRows}`);
    } catch (err) {
      // A table/column this DB does not have is not fatal for a purge.
      console.warn(`  skip (${err.code}): ${sql.slice(0, 60)}…`);
    }
  }
  await conn.query("DROP TABLE IF EXISTS load_u, load_p, load_o, load_post");
  const res = await pgClient.query(
    "DELETE FROM inventory_v2 WHERE sku LIKE 'LOAD-%'",
  );
  console.log(`  pg inventory_v2: -${res.rowCount}`);
}

// ---------- seed ----------
async function seed(conn, pgClient) {
  const [[existing]] = await conn.query(
    "SELECT COUNT(*) AS n FROM users WHERE username LIKE 'load.%'",
  );
  if (Number(existing.n) > 0)
    throw new Error("Load data already present — run --purge first");

  const nextId = async (table) => {
    const [[row]] = await conn.query(
      `SELECT COALESCE(MAX(id),0)+1 AS n FROM ${table}`,
    );
    return Number(row.n);
  };
  const t0 = Date.now();
  console.log("Volume:", VOLUME);

  // users
  const passwordHash = await bcrypt.hash(LOAD_PASSWORD, 10);
  let userId = await nextId("users");
  const sellerIds = [];
  const buyerIds = [];
  const userRows = [];
  const makeUser = (username, roleId) => {
    const name = `${pick(LAST_NAMES)} ${pick(FIRST_NAMES)}`;
    const createdAt = randomDate(RANGE_START - 180 * DAY_MS, RANGE_START);
    userRows.push([
      userId,
      publicId("usr"),
      username,
      passwordHash,
      `${username}@example.com`,
      name,
      null,
      1,
      createdAt,
      createdAt,
      roleId,
    ]);
    return userId++;
  };
  for (let i = 1; i <= VOLUME.sellers; i++)
    sellerIds.push(makeUser(`load.seller${String(i).padStart(2, "0")}`, 2));
  for (let i = 1; i <= VOLUME.buyers; i++)
    buyerIds.push(makeUser(`load.buyer${String(i).padStart(4, "0")}`, 3));
  await bulkInsert(
    conn,
    "users",
    [
      "id",
      "public_id",
      "username",
      "password",
      "email",
      "name",
      "avatar",
      "isActive",
      "createdAt",
      "updatedAt",
      "role_id",
    ],
    userRows,
  );

  // products (+ categories, + PG inventory)
  let productId = await nextId("products");
  const products = [];
  const productRows = [];
  const productCategoryRows = [];
  const productsBySeller = new Map(sellerIds.map((id) => [id, []]));
  for (let i = 1; i <= VOLUME.products; i++) {
    const categoryId = pick(CATEGORY_IDS);
    const vocab = CATALOG[categoryId];
    const sellerId =
      sellerIds[Math.floor(Math.pow(rand(), 1.6) * sellerIds.length)]; // skewed: a few big shops
    const name = `${pick(vocab.nouns)} ${pick(vocab.lines)} ${randInt(1, 99)}${pick(["", " Pro", " Plus", " Max", " Lite", " SE"])} ${pick(vocab.specs)}`;
    const price =
      Math.round(randInt(vocab.price[0], vocab.price[1]) / 10_000) * 10_000 -
      10_000 +
      10_000;
    const stock = weighted([
      [0, 3],
      [randInt(1, 20), 12],
      [randInt(21, 1000), 85],
    ]);
    const isActive = rand() < 0.95 ? 1 : 0;
    const createdAt = randomDate(RANGE_START, RANGE_END - 7 * DAY_MS);
    const sku = `LOAD-${String(i).padStart(6, "0")}`;
    const product = {
      id: productId,
      publicId: publicId("prod"),
      name,
      price,
      sellerId,
      createdAt,
      isActive,
      weight: randInt(vocab.weight[0], vocab.weight[1]),
    };
    products.push(product);
    if (isActive) productsBySeller.get(sellerId).push(product);
    productRows.push([
      productId,
      product.publicId,
      name,
      `${name} — hàng chính hãng, bảo hành 12 tháng. Dữ liệu load test.`,
      price,
      stock,
      sku,
      sellerId,
      isActive,
      0,
      "new",
      product.weight,
      "ready",
      0,
      createdAt,
      createdAt,
    ]);
    productCategoryRows.push([productId, categoryId]);
    product.stock = stock;
    product.sku = sku;
    productId++;
  }
  await bulkInsert(
    conn,
    "products",
    [
      "id",
      "public_id",
      "name",
      "description",
      "price",
      "stock_quantity",
      "sku",
      "user_id",
      "is_active",
      "approval_blocked",
      "condition",
      "weight",
      "risk_scoring_status",
      "risk_score",
      "created_at",
      "updated_at",
    ],
    productRows,
  );
  await bulkInsert(
    conn,
    "product_categories",
    ["product_id", "category_id"],
    productCategoryRows,
  );

  for (let i = 0; i < products.length; i += 500) {
    const chunk = products.slice(i, i + 500);
    const params = [];
    const tuples = chunk.map((p, k) => {
      params.push(p.id, p.sku, p.stock, p.isActive === 1);
      const b = k * 4;
      return `($${b + 1}, NULL, $${b + 2}, $${b + 3}, 0, 0, $${b + 4})`;
    });
    await pgClient.query(
      `INSERT INTO inventory_v2 (product_id, product_sku_id, sku, available_stock, reserved_stock, minimum_stock, is_active) VALUES ${tuples.join(",")}`,
      params,
    );
  }
  console.log(`  pg inventory_v2: +${products.length}`);

  // orders + items
  let orderId = await nextId("orders");
  let orderItemId = await nextId("order_items");
  const orderRows = [];
  const itemRows = [];
  const purchasedPairs = []; // [buyerId, productId] of completed orders → review source
  const activeSellers = sellerIds.filter(
    (id) => productsBySeller.get(id).length > 0,
  );
  for (let i = 0; i < VOLUME.orders; i++) {
    const buyerId =
      buyerIds[Math.floor(Math.pow(rand(), 1.3) * buyerIds.length)];
    const sellerId = pick(activeSellers);
    const sellerProducts = productsBySeller.get(sellerId);
    const lineCount = weighted([
      [1, 70],
      [2, 22],
      [3, 8],
    ]);
    const lines = new Map();
    for (let l = 0; l < lineCount; l++) {
      const product = pick(sellerProducts);
      lines.set(product.id, {
        product,
        quantity: weighted([
          [1, 80],
          [2, 15],
          [3, 5],
        ]),
      });
    }
    const latestProductMs = Math.max(
      ...[...lines.values()].map((line) => line.product.createdAt.getTime()),
    );
    const createdAt = randomDate(latestProductMs + DAY_MS, RANGE_END);
    const status = weighted([
      ["completed", 60],
      ["canceled", 10],
      ["refunded", 2],
      ["delivering", 5],
      ["shipped", 5],
      ["processing", 5],
      ["confirmed", 5],
      ["pending", 8],
    ]);
    const paymentMethod = weighted([
      ["cod", 70],
      ["vnpay", 15],
      ["zalopay", 15],
    ]);
    const shippingFee = pick([0, 22000, 30000, 35000]);
    let subtotal = 0;
    for (const { product, quantity } of lines.values()) {
      subtotal += product.price * quantity;
      itemRows.push([
        orderItemId++,
        orderId,
        product.id,
        product.publicId,
        sellerId,
        product.name,
        null,
        quantity,
        product.price,
        product.weight,
      ]);
      if (status === "completed")
        purchasedPairs.push([buyerId, product.id, createdAt]);
    }
    const total = subtotal + shippingFee;
    const isPaid =
      paymentMethod === "cod"
        ? status === "completed" || status === "refunded"
        : status !== "pending" && status !== "canceled";
    const paidAt = isPaid
      ? new Date(
          createdAt.getTime() + (paymentMethod === "cod" ? 3 * DAY_MS : 60_000),
        )
      : null;
    // A non-terminal order without a waybill would be canceled by the hourly
    // stale-reservation sweep (and fire RMQ releases) — give every load order a
    // fake waybill code so the sweeper leaves them alone.
    const ghnCode = `LOADGHN${String(orderId).padStart(8, "0")}`;
    const address = `${pick(LAST_NAMES)} ${pick(FIRST_NAMES)}|09${randInt(10000000, 99999999)}|${pick(STREETS)}|Phường Tân Định|Quận 1|Hồ Chí Minh`;
    const updatedAt = new Date(
      Math.min(createdAt.getTime() + randInt(0, 6) * DAY_MS, RANGE_END),
    );
    orderRows.push([
      orderId,
      publicId("ord"),
      buyerId,
      sellerId,
      status,
      total,
      paymentMethod,
      address,
      paymentMethod === "cod" ? total : null,
      shippingFee,
      ghnCode,
      randomUUID(),
      createdAt,
      updatedAt,
      1442,
      "20110",
      paidAt,
    ]);
    orderId++;
  }
  await bulkInsert(
    conn,
    "orders",
    [
      "id",
      "public_id",
      "user_id",
      "seller_id",
      "status",
      "total",
      "payment_method",
      "shipping_address",
      "cod_amount",
      "shipping_fee",
      "ghn_order_code",
      "reservation_key",
      "created_at",
      "updated_at",
      "to_district_id",
      "to_ward_code",
      "paid_at",
    ],
    orderRows,
  );
  await bulkInsert(
    conn,
    "order_items",
    [
      "id",
      "order_id",
      "product_id",
      "product_public_id",
      "seller_id",
      "product_name",
      "product_image",
      "quantity",
      "price",
      "weight",
    ],
    itemRows,
  );

  // reviews — only from completed purchases (the real gate), unique (product,user)
  const reviewKeys = new Set();
  const reviewRows = [];
  for (
    let i = 0;
    i < purchasedPairs.length && reviewRows.length < VOLUME.reviews;
    i++
  ) {
    const [buyerId, pid, orderedAt] =
      purchasedPairs[Math.floor(rand() * purchasedPairs.length)];
    const key = `${pid}:${buyerId}`;
    if (reviewKeys.has(key)) continue;
    reviewKeys.add(key);
    const at = new Date(
      Math.min(orderedAt.getTime() + randInt(3, 20) * DAY_MS, RANGE_END),
    );
    reviewRows.push([
      pid,
      buyerId,
      weighted([
        [5, 50],
        [4, 28],
        [3, 12],
        [2, 5],
        [1, 5],
      ]),
      pick(REVIEW_TEXTS),
      at,
      at,
    ]);
  }
  await bulkInsert(
    conn,
    "product_reviews",
    ["product_id", "user_id", "rating", "comment", "created_at", "updated_at"],
    reviewRows,
  );
  await conn.query(
    "UPDATE products p JOIN (SELECT product_id, ROUND(AVG(rating),2) avg_rating, COUNT(*) n FROM product_reviews GROUP BY product_id) r ON r.product_id = p.id SET p.rating = r.avg_rating, p.rating_count = r.n WHERE p.sku LIKE 'LOAD-%'",
  );

  // wishlist
  const wishKeys = new Set();
  const wishRows = [];
  while (wishRows.length < VOLUME.wishlist) {
    const buyerId = pick(buyerIds);
    const product = products[Math.floor(Math.pow(rand(), 2) * products.length)];
    const key = `${buyerId}:${product.id}`;
    if (wishKeys.has(key)) continue;
    wishKeys.add(key);
    wishRows.push([
      buyerId,
      product.id,
      randomDate(product.createdAt.getTime()),
    ]);
  }
  await bulkInsert(
    conn,
    "wishlist_items",
    ["user_id", "product_id", "created_at"],
    wishRows,
  );

  // follows
  const followKeys = new Set();
  const followRows = [];
  const maxFollows = Math.min(
    VOLUME.follows,
    buyerIds.length * sellerIds.length,
  );
  while (followRows.length < maxFollows) {
    const follower = pick(buyerIds);
    const following =
      sellerIds[Math.floor(Math.pow(rand(), 1.5) * sellerIds.length)];
    const key = `${follower}:${following}`;
    if (followKeys.has(key)) continue;
    followKeys.add(key);
    followRows.push([follower, following, randomDate(RANGE_START)]);
  }
  await bulkInsert(
    conn,
    "follows",
    ["follower_id", "following_id", "created_at"],
    followRows,
  );

  // posts / comments / likes
  let postId = await nextId("posts");
  const postRows = [];
  const postMeta = [];
  const authors = [...sellerIds, ...buyerIds];
  for (let i = 0; i < VOLUME.posts; i++) {
    const authorId = rand() < 0.3 ? pick(sellerIds) : pick(buyerIds);
    const product = rand() < 0.4 ? pick(products) : null;
    const createdAt = randomDate(
      product ? product.createdAt.getTime() : RANGE_START,
    );
    postRows.push([
      postId,
      publicId("post"),
      authorId,
      product ? product.id : null,
      `${pick(POST_TEXTS)} #load${i + 1}`,
      null,
      null,
      0,
      createdAt,
      createdAt,
    ]);
    postMeta.push({ id: postId, createdAt });
    postId++;
  }
  await bulkInsert(
    conn,
    "posts",
    [
      "id",
      "public_id",
      "user_id",
      "product_id",
      "content",
      "image_urls",
      "video_url",
      "is_hidden",
      "created_at",
      "updated_at",
    ],
    postRows,
  );

  let commentId = await nextId("comments");
  const commentRows = [];
  for (let i = 0; i < VOLUME.comments; i++) {
    const post = postMeta[Math.floor(Math.pow(rand(), 1.4) * postMeta.length)];
    commentRows.push([
      commentId,
      publicId("cmt"),
      post.id,
      pick(authors),
      pick(COMMENT_TEXTS),
      randomDate(post.createdAt.getTime()),
      `${commentId}.`,
      null,
    ]);
    commentId++;
  }
  await bulkInsert(
    conn,
    "comments",
    [
      "id",
      "public_id",
      "post_id",
      "user_id",
      "content",
      "created_at",
      "mpath",
      "parentId",
    ],
    commentRows,
  );

  const likeKeys = new Set();
  const likeRows = [];
  const maxLikes = Math.min(VOLUME.postLikes, postMeta.length * authors.length);
  while (likeRows.length < maxLikes) {
    const post = postMeta[Math.floor(Math.pow(rand(), 1.4) * postMeta.length)];
    const likerId = pick(authors);
    const key = `${post.id}:${likerId}`;
    if (likeKeys.has(key)) continue;
    likeKeys.add(key);
    likeRows.push([post.id, likerId, randomDate(post.createdAt.getTime())]);
  }
  await bulkInsert(
    conn,
    "post_likes",
    ["post_id", "user_id", "created_at"],
    likeRows,
  );

  await conn.query(
    "ANALYZE TABLE users, products, product_categories, orders, order_items, product_reviews, wishlist_items, follows, posts, comments, post_likes",
  );
  await pgClient.query("ANALYZE inventory_v2");
  console.log(`Done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

const conn = await connectMysql();
const pgClient = await connectPg();
try {
  if (isPurge) await purge(conn, pgClient);
  else await seed(conn, pgClient);
} finally {
  await conn.end();
  await pgClient.end();
}
