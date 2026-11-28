-- nodeA-20261128-001-add-orders-created-at-index
-- ADMIN-ORDERS-PERF-01. The admin order list (GET_ALL_ORDERS) pages the whole
-- `orders` table ORDER BY created_at DESC, id DESC. The only created_at index
-- was (status, created_at), so an unfiltered page was a full table scan plus a
-- filesort of every wide row: ~40ms for page 1 and ~70ms at OFFSET 9980 on a
-- 50k-order local dataset, growing linearly with the table. (created_at, id)
-- lets MySQL read the index backwards and stop after LIMIT rows.
-- Additive + idempotent (guarded by INFORMATION_SCHEMA.STATISTICS), online DDL
-- (ALGORITHM=INPLACE, LOCK=NONE). Safe to re-run.

SET @schema := DATABASE();

SET @has_orders_created_idx := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = @schema
    AND TABLE_NAME = 'orders'
    AND INDEX_NAME = 'idx_orders_created_at_id'
);
SET @sql_orders_created_idx := IF(
  @has_orders_created_idx = 0,
  'ALTER TABLE `orders` ADD INDEX `idx_orders_created_at_id` (`created_at`, `id`), ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_orders_created_idx FROM @sql_orders_created_idx;
EXECUTE stmt_orders_created_idx;
DEALLOCATE PREPARE stmt_orders_created_idx;
