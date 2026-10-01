'use strict';

const express = require('express');
const { resolveActor } = require('../../middleware/resolveActor');
const {
  employeeHasActiveTableAssignment,
  employeeCanAccessOrder,
} = require('../../lib/employeeOrderAccess');
const config = require('../../config');

const {
  calculateCanonicalOrderPricing,
} = require('../../lib/orderPricing');

module.exports = function buildOrdersRouter({ pool, verifyToken, handleError }) {
  const router = express.Router();


  // Must match Postgres enum: OPEN, SENT, READY, CLOSED, CANCELLED
  const allowedStatus = ['OPEN', 'SENT', 'READY', 'CLOSED', 'CANCELLED'];
  const allowedPriority = ['Low', 'Medium', 'High', 'Urgent'];
  const allowedPaymentMethod = ['cash', 'card'];

  const OrdersQ = require('./orders.queries');
  const OrdersLifecycle = require('./orders.lifecycle');

  const isUuid = (v) =>
    typeof v === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);

  // Phase 9.1.B — Idempotency helpers
  const getIdempotencyKey = (req) =>
    String(req.get('Idempotency-Key') || req.get('idempotency-key') || '').trim();

  const isValidIdempotencyKey = (value) =>
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 128 &&
    /^[\x21-\x7E]+$/.test(value);

  const isProd = String(config.app.nodeEnv || '').toLowerCase() === 'production';

  const stableItemHashPayload = (
    restaurantId,
    tableId,
    checkId,
    orderType,
    items
  ) => {
    const norm = (items || []).map((it) => {
      const modifiers = Array.isArray(it.modifiers)
        ? it.modifiers.map((group) => ({
            group_id: group.group_id,
            option_ids: Array.isArray(group.option_ids)
              ? [...group.option_ids].sort()
              : [],
          }))
        : [];

      modifiers.sort((a, b) =>
        String(a.group_id || '').localeCompare(String(b.group_id || ''))
      );

      return {
        menu_item_id: it.menu_item_id,
        quantity: it.quantity,
        modifiers,
      };
    });

    norm.sort((a, b) => {
      const ak = `${a.menu_item_id}|${JSON.stringify(a.modifiers)}`;
      const bk = `${b.menu_item_id}|${JSON.stringify(b.modifiers)}`;
      if (ak < bk) return -1;
      if (ak > bk) return 1;
      return a.quantity - b.quantity;
    });

    const payload = {
      restaurantId,
      tableId: tableId || null,
      items: norm,
    };

    if (orderType === 'QUICK') {
      payload.orderType = orderType;
    }

    if (checkId) {
      payload.checkId = checkId;
    }

    return JSON.stringify(payload);
  };

  // Phase 7.1 — Role scope helpers (route-level)
  const MANAGER_SCOPE = new Set(['manager']);
  const isManagerScope = (role) => MANAGER_SCOPE.has(String(role || '').toLowerCase());

  const OPERATIONAL_SCOPE = new Set(['manager', 'employee']);
  const isOperationalScope = (role) => OPERATIONAL_SCOPE.has(String(role || '').toLowerCase());



  const normalizeRoleForDb = (rawRole) => {
    const r = String(rawRole || '').trim().toLowerCase();
    if (r === 'manager') return 'Manager';
    if (r === 'employee' || r === 'staff') return 'Employee';
    if (r === 'customer') return 'Customer';
    return null;
  };



  // Phase 7.1 — Resolve backend user UUID + restaurant scope from Firebase uid.
  // Visibility must be enforced by backend queries, not client filtering.
  const resolveActorContext = async (req) => {
    try {
      const actor = await resolveActor(pool, req);

      if (!actor?.userId || !actor?.restaurantId) {
        const e = new Error('User missing restaurant scope');
        e.status = 403;
        throw e;
      }

      return actor;
    } catch (err) {
      if (Number.isInteger(err?.statusCode) && !Number.isInteger(err?.status)) {
        err.status = err.statusCode;
      }
      throw err;
    }
  };

  // Phase 7.1 — Manager-only guard helper
  const requireManagerScope = async (req, res) => {
    const ctx = await resolveActorContext(req);
    if (!isManagerScope(ctx.role)) {
      res.status(403).json({ error: 'Forbidden' });
      return null;
    }
    return ctx;
  };

  // Phase 17 — KDS is a restaurant-scoped operational surface.
  // Any authenticated, provisioned user with a resolved restaurant scope may load KDS.
  const requireKitchenScope = async (req, res) => {
    const ctx = await resolveActorContext(req);

    if (!ctx?.restaurantId || !isOperationalScope(ctx.role)) {
      res.status(403).json({ error: 'Forbidden' });
      return null;
    }
    return ctx;
  };

  // Phase 7.1 — Enforce per-order visibility for non-manager scope.
  const assertOrderVisible = async (order, ctx) => {
    if (!order) return false;
    if (isManagerScope(ctx.role)) return true;

    if (String(ctx.role || '').toLowerCase() === 'employee') {
      return employeeCanAccessOrder({
        pool,
        restaurantId: ctx.restaurantId,
        userId: ctx.userId,
        order,
      });
    }

    return order.created_by_user_id === ctx.userId;
  };

  const validate = (rules) => (req, res, next) => {
    for (const [field, check] of Object.entries(rules)) {
      if (!check(req.body[field])) {
        return res.status(400).json({ error: `Invalid or missing '${field}'` });
      }
    }
    next();
  };

  // Phase 9.5B — Normalize DB outage errors to 503 for this router (route-level handling)
  const isDbUnavailableErr = (err) => {
    if (!err) return false;
    // Node may wrap dual-stack connection failures in AggregateError with inner errors[]
    if (Array.isArray(err.errors) && err.errors.length) {
      return err.errors.some((e) => isDbUnavailableErr(e));
    }
    const code = String(err.code || '').toUpperCase();
    if (
      code === 'ECONNREFUSED' ||
      code === 'ETIMEDOUT' ||
      code === 'ENOTFOUND' ||
      code === 'EPIPE' ||
      code === 'ECONNRESET' ||
      code === 'ECONNABORTED' ||
      code === '57P01' || // admin_shutdown
      code === '57P02' || // crash_shutdown
      code === '57P03' || // cannot_connect_now
      code === '53300' || // too_many_connections
      code === '53400'    // configuration_limit_exceeded
    ) return true;

    // Handle wrapped errors
    if (err.cause) return isDbUnavailableErr(err.cause);

    return false;
  };

  const handleErrorWithStatus = (res, err) => {
    if (isDbUnavailableErr(err)) {
      return res.status(503).json({
        error: 'Service unavailable',
        code: 'DB_UNAVAILABLE',
      });
    }

    if (err && Number.isInteger(err.status)) {
      const status = [400, 401, 403, 404, 409].includes(err.status)
        ? err.status
        : 500;

      const messageByStatus = {
        400: 'Invalid request',
        401: 'Unauthorized',
        403: 'Forbidden',
        404: 'Not found',
        409: 'Request conflict',
        500: 'Internal server error',
      };

      return res.status(status).json({
        error: messageByStatus[status],
      });
    }

    return handleError(res, err);
  };



  // List orders (current behavior: history)
  router.get('/', verifyToken, async (req, res) => {
    try {
      const ctx = await resolveActorContext(req);
      const rows = await OrdersQ.listHistoryScoped(pool, ctx);
      res.json({ orders: rows });
    } catch (err) {
      handleErrorWithStatus(res, err);
    }
  });

  // Quote order pricing (read-only, pre-payment)
  router.post(
    '/quote',
    validate({
      restaurant_id: (v) => v === undefined || isUuid(v),
      restaurantId: (v) => v === undefined || isUuid(v),
      items: (v) =>
        Array.isArray(v) &&
        v.length > 0 &&
        v.every(
          (it) =>
            it &&
            isUuid(it.menu_item_id) &&
            Number.isInteger(it.quantity) &&
            it.quantity > 0 &&
            (it.modifiers === undefined ||
              (Array.isArray(it.modifiers) &&
                it.modifiers.every(
                  (group) =>
                    group &&
                    isUuid(group.group_id) &&
                    Array.isArray(group.option_ids) &&
                    group.option_ids.every((optionId) => isUuid(optionId))
                )))
        ),
    }),
    verifyToken,
    async (req, res) => {
      try {
        const restaurantId =
          req.body?.restaurant_id || req.body?.restaurantId;

        if (!restaurantId || !isUuid(restaurantId)) {
          const err = new Error('Invalid restaurant id');
          err.status = 400;
          throw err;
        }

        const items = Array.isArray(req.body?.items)
          ? req.body.items
          : [];

        const query = async (step, sql, params) => {
          try {
            return await pool.query(sql, params);
          } catch (err) {
            req.logEvent?.('error', {
              at: 'orders.routes',
              event: 'order.quote_step_failed',
              requestId: req.requestId || null,
              step,
              failureType: isDbUnavailableErr(err)
                ? 'database_unavailable'
                : 'database_operation_failed',
            });
            throw err;
          }
        };

        const pricing = await calculateCanonicalOrderPricing({
          query,
          restaurantId,
          items,
        });

        return res.status(200).json({
          quote: {
            subtotal_cents: pricing.subtotal_cents,
            tax_cents: pricing.tax_cents,
            tip_cents: pricing.tip_cents,
            total_cents: pricing.total_cents,
            automatic_gratuity_enabled:
              pricing.automatic_gratuity_enabled,
            automatic_gratuity_bps:
              pricing.automatic_gratuity_bps,
          },
        });
      } catch (err) {
        return handleErrorWithStatus(res, err);
      }
    }
  );

  // Create order (customer checkout)
  router.post(
    '/',
    validate({
      // Accept either restaurant_id (preferred) or restaurantId (client)
      restaurant_id: (v) => v === undefined || isUuid(v),
      restaurantId: (v) => v === undefined || isUuid(v),
      table_id: (v) =>
        v === undefined ||
        v === null ||
        (typeof v === 'string' && v.trim().length > 0) ||
        Number.isInteger(v),
      items: (v) =>
        Array.isArray(v) &&
        v.length > 0 &&
        v.every(
          (it) =>
            it &&
            isUuid(it.menu_item_id) &&
            Number.isInteger(it.quantity) &&
            it.quantity > 0 &&
            (it.modifiers === undefined ||
              (Array.isArray(it.modifiers) &&
                it.modifiers.every(
                  (group) =>
                    group &&
                    isUuid(group.group_id) &&
                    Array.isArray(group.option_ids) &&
                    group.option_ids.every((optionId) => isUuid(optionId))
                )))
        ),
      // Accept either total_cents (preferred) or total_price (legacy dollars)
      total_cents: (v) => v === undefined || (Number.isInteger(v) && v >= 0),
      total_price: (v) => v === undefined || (typeof v === 'number' && v >= 0),
    }),
    verifyToken,
    async (req, res, next) => {
      let client = null;

      try {
        client = await pool.connect();
      } catch (err) {
        req.logEvent?.('error', {
          at: 'orders.routes',
          event: 'order.database_connection_failed',
          requestId: req.requestId || null,
          failureType: isDbUnavailableErr(err)
            ? 'database_unavailable'
            : 'database_connection_failed',
        });

        return handleErrorWithStatus(res, err);
      }

      const q = async (step, text, params) => {
        try {
          return await client.query(text, params);
        } catch (err) {
          req.logEvent?.('error', {
            at: 'orders.routes',
            event: 'order.transaction_step_failed',
            requestId: req.requestId || null,
            step,
            failureType: isDbUnavailableErr(err)
              ? 'database_unavailable'
              : 'database_operation_failed',
          });
          throw err;
        }
      };

      const restaurant_id = req.body.restaurant_id || req.body.restaurantId;

      const { items } = req.body;

      const idempotencyKey = getIdempotencyKey(req);

      if (idempotencyKey && !isValidIdempotencyKey(idempotencyKey)) {
        client?.release();
        return res.status(400).json({
          error: 'Invalid Idempotency-Key header',
        });
      }

      if (isProd && !idempotencyKey) {
        client?.release();
        return res.status(400).json({ error: 'Missing Idempotency-Key header' });
      }

      // Phase 17 — Customer checkout must be restaurant-valid, not staff-scope-bound.
      // Customer actors may be provisioned against the explicitly selected restaurant context
      // because dine-customer selects restaurant at runtime rather than from staff token scope.
      const requestedRestaurantId = isUuid(restaurant_id) ? restaurant_id : null;

      let ctx;
      let isCustomerActor = false;

      if (!req.user?.uid) {
        client?.release();
        return res.status(401).json({ error: 'Unauthorized' });
      }

      let existingActorRow = null;

      try {
        const existingActor = await q(
          'lookup actor user row for create-order classification',
          `SELECT id, role, restaurant_id, active
           FROM users
           WHERE firebase_uid = $1
           LIMIT 1`,
          [req.user.uid]
        );
        existingActorRow = existingActor.rows?.[0] || null;
      } catch (e) {

        client?.release();
        return handleErrorWithStatus(res, e);
      }

      const existingActorRole = String(existingActorRow?.role || '').trim().toLowerCase();



      if (!existingActorRow) {
        if (!isUuid(requestedRestaurantId)) {
          client?.release();
          return res.status(400).json({ error: "Invalid or missing 'restaurant_id'" });
        }

        try {
          await q(
            'insert customer user row for requested restaurant',
            `INSERT INTO users (firebase_uid, role, restaurant_id, active, created_at)
             VALUES ($1, 'Customer', $2, true, NOW())`,
            [req.user.uid, requestedRestaurantId]
          );


        } catch (e) {

          client?.release();
          return handleErrorWithStatus(res, e);
        }
      } else if (existingActorRole === 'customer') {
        if (!isUuid(requestedRestaurantId)) {
          client?.release();
          return res.status(400).json({ error: "Invalid or missing 'restaurant_id'" });
        }

        if (existingActorRow.restaurant_id !== requestedRestaurantId) {
          client?.release();
          return res.status(403).json({ error: 'Forbidden' });
        }
      }

      try {
        ctx = await resolveActorContext(req);

      } catch (e) {

        client?.release();
        return handleErrorWithStatus(res, e);
      }

      isCustomerActor = String(ctx.role || '').trim().toLowerCase() === 'customer';

      const orderOrigin = isCustomerActor ? 'CUSTOMER' : 'STAFF';
      const actorRoleForDb = normalizeRoleForDb(ctx.role);
      const actorTypeForDb = isCustomerActor ? 'CUSTOMER' : 'USER';
      const createdByUserIdForOrder = ctx.userId;
      const actorUserIdForDb = isCustomerActor ? null : ctx.userId;
      const actorFirebaseUidForDb = isCustomerActor ? req.user.uid : null;

      if (!actorRoleForDb) {
        client?.release();
        return res.status(403).json({ error: 'Forbidden' });
      }

      let restaurantIdFinal = null;

      if (isCustomerActor) {
        restaurantIdFinal = requestedRestaurantId;
      } else {

        const scopedRestaurantId = ctx.restaurantId;
        if (requestedRestaurantId && requestedRestaurantId !== scopedRestaurantId) {

          client?.release();
          return res.status(403).json({ error: 'Forbidden' });
        }
        restaurantIdFinal = scopedRestaurantId;
      }

      if (!isUuid(restaurantIdFinal)) {
        client?.release();
        return res.status(400).json({ error: "Invalid or missing 'restaurant_id'" });
      }

      const tableIdRaw = req.body?.table_id;
      const tableId =
        tableIdRaw === undefined || tableIdRaw === null
          ? null
          : String(tableIdRaw).trim().length > 0
            ? String(tableIdRaw).trim()
            : null;

      const checkIdRaw = req.body?.check_id;
      const checkId =
        checkIdRaw === undefined ||
        checkIdRaw === null ||
        String(checkIdRaw).trim() === ''
          ? null
          : String(checkIdRaw).trim();

      const rawOrderType =
        req.body?.type === undefined ||
        req.body?.type === null ||
        String(req.body.type).trim() === ''
          ? 'DINE_IN'
          : String(req.body.type).trim().toUpperCase();

      const orderType =
        rawOrderType === 'DINE_IN' ||
        rawOrderType === 'QUICK'
          ? rawOrderType
          : null;

      if (!orderType) {
        return res.status(400).json({
          error: 'Invalid order type.',
        });
      }

      if (
        checkId &&
        !isUuid(checkId)
      ) {
        return res.status(400).json({
          error: 'Invalid check_id.',
        });
      }

      if (
        tableId &&
        checkId
      ) {
        return res.status(400).json({
          error:
            'Order cannot include both table_id and check_id',
        });
      }

      if (
        ctx.role === 'Employee' &&
        tableId &&
        !checkId &&
        orderType !== 'QUICK'
      ) {
        const hasAssignment = await employeeHasActiveTableAssignment({
          pool,
          restaurantId: restaurantIdFinal,
          tableId,
          userId: ctx.userId,
        });

        if (!hasAssignment) {
          return res.status(403).json({
            error: 'Employee is not assigned to this table',
          });
        }
      }

      if (
        orderOrigin === 'CUSTOMER' &&
        checkId
      ) {
        return res.status(403).json({
          error:
            'Customer orders cannot belong to a bar check.',
        });
      }

      if (
        orderType === 'QUICK' &&
        orderOrigin === 'CUSTOMER'
      ) {
        return res.status(403).json({
          error:
            'Quick orders are staff-only.',
        });
      }

      if (
        orderType === 'QUICK' &&
        tableId
      ) {
        return res.status(400).json({
          error:
            'Quick orders cannot include table_id.',
        });
      }

      if (
        orderType === 'QUICK' &&
        checkId
      ) {
        return res.status(400).json({
          error:
            'Quick orders cannot include check_id.',
        });
      }

      try {
        await q('BEGIN', 'BEGIN');

        if (checkId) {
          const checkResult = await q(
            'lock bar check',
            `SELECT
               id,
               restaurant_id,
               status,
               check_type
             FROM checks
             WHERE id = $1
               AND restaurant_id = $2
               AND check_type = 'BAR'
             FOR UPDATE`,
            [
              checkId,
              restaurantIdFinal,
            ]
          );

          if (checkResult.rows.length !== 1) {
            await q('ROLLBACK', 'ROLLBACK');

            return res.status(404).json({
              error: 'Bar check not found.',
            });
          }

          if (
            checkResult.rows[0].status !== 'OPEN'
          ) {
            await q('ROLLBACK', 'ROLLBACK');

            return res.status(409).json({
              error: 'Bar check is not open.',
            });
          }
        }

        // Phase 40K — Transactional order-creation idempotency.
        if (idempotencyKey) {
          const signature = stableItemHashPayload(
            restaurantIdFinal,
            tableId,
            checkId,
            orderType,
            items
          );

          const actorScope = actorUserIdForDb
            ? `user:${actorUserIdForDb}`
            : actorFirebaseUidForDb
              ? `firebase:${actorFirebaseUidForDb}`
              : null;

          if (!actorScope) {
            throw new Error(
              'ORDER_IDEMPOTENCY_ACTOR_REQUIRED'
            );
          }

          await q(
            'lock order idempotency scope',
            `SELECT pg_advisory_xact_lock(
               hashtextextended($1, 0)
             )`,
            [
              [
                'ORDER_CREATED',
                restaurantIdFinal,
                actorScope,
                idempotencyKey,
              ].join(':'),
            ]
          );

          const existingEventResult = await q(
            'idempotency lookup',
            `SELECT
               e.order_id,
               e.meta->>'signature' AS signature
             FROM order_events e
             WHERE e.event_type = 'ORDER_CREATED'
               AND e.restaurant_id = $1
               AND e.idempotency_key = $2
               AND CASE
                 WHEN e.actor_user_id IS NOT NULL
                   THEN 'user:' || e.actor_user_id::text
                 WHEN e.actor_firebase_uid IS NOT NULL
                   THEN 'firebase:' || e.actor_firebase_uid
                 ELSE NULL
               END = $3
             LIMIT 2`,
            [
              restaurantIdFinal,
              idempotencyKey,
              actorScope,
            ]
          );

          if (existingEventResult.rows.length > 1) {
            throw new Error(
              'ORDER_IDEMPOTENCY_STATE_INVALID'
            );
          }

          if (existingEventResult.rows.length === 1) {
            const existingEvent = existingEventResult.rows[0];

            if (existingEvent.signature !== signature) {
              await q('ROLLBACK', 'ROLLBACK');

              return res.status(409).json({
                error:
                  'Idempotency key cannot be reused for a different request.',
              });
            }

            const existingOrderResult = await q(
              'idempotency hydrate order',
              `SELECT *
               FROM orders
               WHERE id = $1
                 AND restaurant_id = $2
               LIMIT 1`,
              [
                existingEvent.order_id,
                restaurantIdFinal,
              ]
            );

            if (existingOrderResult.rows.length !== 1) {
              throw new Error(
                'ORDER_IDEMPOTENCY_STATE_INVALID'
              );
            }

            await q('COMMIT', 'COMMIT');

            return res.status(200).json({
              order: existingOrderResult.rows[0],
            });
          }
        }

        const {
          normalizedItems,
          subtotal_cents,
          tax_cents,
          tip_cents,
          total_cents,
        } = await calculateCanonicalOrderPricing({
          query: q,
          restaurantId: restaurantIdFinal,
          items,
        });

        const paid_cents = 0;

        const orderResult = await q(
          'insert orders',
          `INSERT INTO orders (
             restaurant_id,
             table_id,
             check_id,
             created_by_user_id,
             order_origin,
             type,
             subtotal_cents,
             tax_cents,
             tip_cents,
             total_cents,
             paid_cents,
             status,
             opened_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'OPEN', NOW())
           RETURNING *`,
          [
            restaurantIdFinal,
            tableId,
            checkId,
            createdByUserIdForOrder,
            orderOrigin,
            orderType,
            subtotal_cents,
            tax_cents,
            tip_cents,
            total_cents,
            paid_cents,
          ]
        );

        const order = orderResult.rows[0];

        for (const it of normalizedItems) {
          const unitPriceCents = it.unit_price_cents_snapshot;
          const lineTotalCents =
            (it.unit_price_cents_snapshot + it.modifier_total_cents) *
            it.quantity;

          const orderItemResult = await q(
            'insert order_item',
            `INSERT INTO order_items (
               restaurant_id,
               order_id,
               menu_item_id,
               name_snapshot,
               unit_price_cents_snapshot,
               quantity,
               line_total_cents
             ) VALUES ($1,$2,$3,$4,$5,$6,$7)
             RETURNING id`,
            [
              restaurantIdFinal,
              order.id,
              it.menu_item_id,
              it.name_snapshot,
              unitPriceCents,
              it.quantity,
              lineTotalCents,
            ]
          );

          const orderItemId = orderItemResult.rows[0].id;

          for (const modifier of it.modifiers) {
            await q(
              'insert order_item_modifier',
              `INSERT INTO order_item_modifiers (
                 restaurant_id,
                 order_item_id,
                 group_id,
                 option_id,
                 group_name_snapshot,
                 option_name_snapshot,
                 price_delta_cents_snapshot,
                 quantity
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
              [
                restaurantIdFinal,
                orderItemId,
                modifier.group_id,
                modifier.option_id,
                modifier.group_name_snapshot,
                modifier.option_name_snapshot,
                modifier.price_delta_cents_snapshot,
                modifier.quantity,
              ]
            );
          }
        }

        // Phase 17 — Always write ORDER_CREATED for every successful order creation.
        // When an idempotency key is present, persist it in event metadata for safe retry lookup.
        const createEventMeta = idempotencyKey
          ? {
              signature: stableItemHashPayload(
                restaurantIdFinal,
                tableId,
                checkId,
                orderType,
                items
              ),
            }
          : {};

        await q(
          'insert order created event',
          `INSERT INTO order_events (
             order_id,
             restaurant_id,
             actor_user_id,
             actor_firebase_uid,
             actor_type,
             actor_role,
             event_type,
             from_status,
             to_status,
             meta,
             idempotency_key
           ) VALUES ($1,$2,$3,$4,$5,$6,'ORDER_CREATED',NULL,'OPEN',$7::jsonb,$8)`,
          [
            order.id,
            restaurantIdFinal,
            actorUserIdForDb,
            actorFirebaseUidForDb,
            actorTypeForDb,
            actorRoleForDb,
            JSON.stringify(createEventMeta),
            idempotencyKey || null,
          ]
        );



        await q('COMMIT', 'COMMIT');
        return res.status(201).json({ order });
      } catch (err) {
        req.logEvent?.('error', {
          at: 'orders.routes',
          event: 'order.transaction_failed',
          requestId: req.requestId || null,
          failureType: isDbUnavailableErr(err)
            ? 'database_unavailable'
            : 'order_creation_failed',
        });

        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          req.logEvent?.('error', {
            at: 'orders.routes',
            event: 'order.transaction_rollback_failed',
            requestId: req.requestId || null,
            failureType: isDbUnavailableErr(rollbackErr)
              ? 'database_unavailable'
              : 'database_operation_failed',
          });
        }

        // Let global error middleware classify DB outages to 503 (Phase 9.5A)
        return next(err);
      } finally {
        client?.release();
      }
    }
  );

  // List order history
  router.get('/history', verifyToken, async (req, res) => {
    try {
      const ctx = await resolveActorContext(req);
      const rows = await OrdersQ.listHistoryScoped(pool, ctx);
      res.json({ history: rows });
    } catch (err) {
      handleErrorWithStatus(res, err);
    }
  });

  // Filter by status
  router.get('/status/:status', verifyToken, async (req, res) => {
    const { status } = req.params;
    if (!allowedStatus.includes(status)) {
      return res.status(400).json({ error: 'Invalid status value' });
    }
    try {
      const ctx = await resolveActorContext(req);
      const rows = await OrdersQ.listByStatusScoped(pool, status, ctx);
      res.json({ orders: rows });
    } catch (err) {
      handleErrorWithStatus(res, err);
    }
  });

  // Phase 8.0 — Canonical active-order awareness route for FloorBoard and other POS awareness surfaces.
  // Manager scope: all active restaurant orders.
  // Employee awareness scope: all table-linked active dining-room orders for the restaurant.
  router.get('/active', verifyToken, async (req, res) => {
    let ctx = null;

    try {
      ctx = await resolveActorContext(req);
      const rows = await OrdersQ.listActiveScoped(pool, ctx);

      // Phase 17 — DEBUG: log aggregate active orders payload


      return res.status(200).json({ active_orders: rows });
    } catch (err) {
      req.logEvent?.(
        'error',
        'orders.active_failed',
        {
          at: 'orders.routes',
          role: ctx?.role || null,
          errorCode: err?.code || null,
          errorName: err?.name || null,
        }
      );

      handleErrorWithStatus(res, err);
    }
  });

  // Phase 8.0 — Canonical table-detail active-order route for POS control surfaces.
  // Table Detail remains table-scoped, restaurant-scoped, and deterministic.
  router.get('/table/:tableId/active', verifyToken, async (req, res) => {
    const tableId = typeof req.params.tableId === 'string' ? req.params.tableId.trim() : '';

    if (!tableId) {
      return res.status(400).json({ error: 'Invalid table id' });
    }

    try {
      const ctx = await resolveActorContext(req);

      if (ctx.role === 'Employee') {
        const hasAssignment = await employeeHasActiveTableAssignment({
          pool,
          restaurantId: ctx.restaurantId,
          tableId,
          userId: ctx.userId,
        });

        if (!hasAssignment) {
          return res.status(403).json({
            error: 'Employee is not assigned to this table',
          });
        }
      }

      const rows = await OrdersQ.listActiveForTableScoped(pool, tableId, ctx);
      return res.status(200).json({ orders: rows });
    } catch (err) {
      handleErrorWithStatus(res, err);
    }
  });

  // Phase 24 — POS table reset flow.
  // Backend-truth reset: close eligible resolved table activity and let POS reload from active-order truth.
  router.post('/table/:tableId/reset', verifyToken, async (req, res) => {
    const tableId = typeof req.params.tableId === 'string' ? req.params.tableId.trim() : '';

    if (!tableId) {
      return res.status(400).json({ error: 'Invalid table id' });
    }

    try {
      const ctx = await resolveActorContext(req);

      if (!isManagerScope(ctx.role)) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      const cur = await pool.query(
        `SELECT id, status, total_cents, paid_cents, comped_cents
         FROM orders
         WHERE restaurant_id = $1
           AND table_id = $2
           AND status NOT IN ('CLOSED', 'CANCELLED')
         ORDER BY opened_at DESC NULLS LAST, id DESC`,
        [ctx.restaurantId, tableId]
      );

      const rows = cur.rows || [];
      const blockingOrder = rows.find((order) => {
        const status = String(order.status || '').toUpperCase();
        const total = Number.isInteger(order.total_cents) ? order.total_cents : 0;
        const paid = Number.isInteger(order.paid_cents) ? order.paid_cents : 0;
        const comped = Number.isInteger(order.comped_cents)
          ? order.comped_cents
          : 0;
        const isFullySettled = paid + comped >= total && total >= 0;

        if (status === 'SENT') return true;
        if (status === 'OPEN') return true;
        if (status === 'READY' && !isFullySettled) return true;
        return false;
      });

      if (blockingOrder) {
        return res.status(409).json({
          error: 'Complete or close all orders before resetting',
          code: 'TABLE_RESET_BLOCKED',
          blocking_order_id: blockingOrder.id,
          blocking_status: blockingOrder.status,
        });
      }

      const eligibleOrders = rows.filter((order) => {
        const status = String(order.status || '').toUpperCase();
        const total = Number.isInteger(order.total_cents) ? order.total_cents : 0;
        const paid = Number.isInteger(order.paid_cents) ? order.paid_cents : 0;
        const comped = Number.isInteger(order.comped_cents)
          ? order.comped_cents
          : 0;

        return status === 'READY' && paid + comped >= total && total >= 0;
      });

      if (eligibleOrders.length === 0) {
        return res.status(200).json({
          table_id: tableId,
          reset: true,
          closed_order_ids: [],
          is_noop: true,
        });
      }

      const closedOrderIds = [];

      for (const order of eligibleOrders) {
        const out = await OrdersLifecycle.transitionOrderStatus(pool, {
          orderId: order.id,
          restaurantId: ctx.restaurantId,
          nextStatus: 'CLOSED',
          actor: ctx,
          meta: { source: 'orders.routes.tableReset' },
        });

        if (out?.notFound) {
          continue;
        }

        if (out?.invalidTransition) {
          return res.status(409).json({
            error: 'Invalid status transition',
            order_id: out.order_id,
            previous_state: out.previous_state,
            requested_state: out.requested_state,
          });
        }

        if (out?.order_id) {
          closedOrderIds.push(out.order_id);
        }
      }

      return res.status(200).json({
        table_id: tableId,
        reset: true,
        closed_order_ids: closedOrderIds,
        is_noop: closedOrderIds.length === 0,
      });
    } catch (err) {
      req.logEvent?.('error', {
        at: 'orders.routes',
        event: 'table.reset_failed',
        requestId: req.requestId || null,
        failureType: isDbUnavailableErr(err)
          ? 'database_unavailable'
          : 'table_reset_failed',
      });
      handleErrorWithStatus(res, err);
    }
  });

    // Phase 7.2 — Manager-only: void an order (CANCELLED) with audit event
    router.post(
        '/:id/void',
        verifyToken,
        validate({
          reason: (v) => typeof v === 'string' && v.trim().length > 0,
        }),
        async (req, res) => {
          const orderId = req.params.id;
          if (!isUuid(orderId)) return res.status(400).json({ error: 'Invalid order id' });
    
          const reason = String(req.body.reason || '').trim();
    
          try {
            const ctx = await requireManagerScope(req, res);
            if (!ctx) return;
    
            const cur = await pool.query(
              `SELECT id, status
               FROM orders
               WHERE id = $1 AND restaurant_id = $2
               LIMIT 1`,
              [orderId, ctx.restaurantId]
            );
    
            if (cur.rowCount === 0) return res.status(404).json({ error: 'Order not found' });
    
            const fromStatus = String(cur.rows[0].status || '').toUpperCase();
    
            if (fromStatus === 'CANCELLED') {
              return res.status(200).json({ order_id: orderId, status: 'CANCELLED', is_noop: true });
            }
    
            const out = await OrdersLifecycle.transitionOrderStatus(pool, {
              orderId,
              restaurantId: ctx.restaurantId,
              nextStatus: 'CANCELLED',
              actor: ctx,
              meta: { source: 'orders.routes.void', reason },
            });
    
            if (out?.notFound) return res.status(404).json({ error: 'Order not found' });
    
            if (out?.invalidTransition) {
              return res.status(409).json({
                error: 'Invalid status transition',
                order_id: out.order_id,
                previous_state: out.previous_state,
                requested_state: out.requested_state,
              });
            }
    
    
            return res.status(200).json({ order_id: out.order_id || orderId, status: 'CANCELLED' });
          } catch (err) {
            handleErrorWithStatus(res, err);
          }
        }
      );
    
      // Phase 40F — Manager-only comp using authoritative comped_cents settlement.
      router.post(
        '/:id/comp',
        verifyToken,
        validate({
          reason: (v) => typeof v === 'string' && v.trim().length > 0,
        }),
        async (req, res) => {
          const orderId = req.params.id;
          if (!isUuid(orderId)) return res.status(400).json({ error: 'Invalid order id' });

          const reason = String(req.body.reason || '').trim();

          try {
            const ctx = await requireManagerScope(req, res);
            if (!ctx) return;

            const out = await OrdersLifecycle.compOrder(pool, {
              orderId,
              restaurantId: ctx.restaurantId,
              actor: ctx,
              meta: { source: 'orders.routes.comp', reason, payment_method: 'comp' },
            });

            if (out?.notFound) {
              return res.status(404).json({ error: 'Order not found' });
            }

            if (out?.invalidState) {
              return res.status(409).json({
                error: 'Cannot comp a cancelled order',
                order_id: out.order_id,
                current_state: out.current_state,
              });
            }

            if (out?.is_noop) {
              return res.status(200).json({
                order_id: out.order_id,
                total_cents: out.total_cents,
                paid_cents: out.paid_cents,
                comped_cents: out.comped_cents,
                is_noop: true,
              });
            }

            return res.status(200).json({
              order_id: out.order_id,
              status: out.current_state,
              total_cents: out.total_cents,
              paid_cents: out.paid_cents,
              comped_cents: out.comped_cents,
            });
          } catch (err) {
            handleErrorWithStatus(res, err);
          }
        }
      );
    
      // Phase 40F — Manager-only atomic status override with canonical audit event.
      router.post(
        '/:id/override-status',
        verifyToken,
        validate({
          to_status: (v) =>
            typeof v === 'string' &&
            allowedStatus.includes(String(v).toUpperCase()),
          reason: (v) => typeof v === 'string' && v.trim().length > 0,
        }),
        async (req, res) => {
          const orderId = req.params.id;

          if (!isUuid(orderId)) {
            return res.status(400).json({ error: 'Invalid order id' });
          }

          const toStatus = String(req.body.to_status || '').toUpperCase();
          const reason = String(req.body.reason || '').trim();

          try {
            const ctx = await requireManagerScope(req, res);
            if (!ctx) return;

            const out = await OrdersLifecycle.overrideOrderStatus(pool, {
              orderId,
              restaurantId: ctx.restaurantId,
              nextStatus: toStatus,
              actor: ctx,
              meta: { reason },
            });

            if (out?.notFound) {
              return res.status(404).json({ error: 'Order not found' });
            }

            return res.status(200).json({
              order_id: out.order_id,
              previous_status: out.previous_state,
              status: out.current_state,
              is_noop: Boolean(out.is_noop),
            });
          } catch (err) {
            handleErrorWithStatus(res, err);
          }
        }
      );

  // KDS active (SENT + READY)
  router.get('/kds/active', verifyToken, async (_req, res) => {
    try {
      const ctx = await requireKitchenScope(_req, res);
      if (!ctx) return;

      const rows = await OrdersQ.listKdsActiveScoped(pool, ctx);
      res.json({ active_orders: rows });
    } catch (err) {
      handleErrorWithStatus(res, err);
    }
  });

  // KDS completed (CLOSED)
  router.get('/kds/completed', verifyToken, async (_req, res) => {
    try {
      const ctx = await requireKitchenScope(_req, res);
      if (!ctx) return;
      const rows = await OrdersQ.listKdsCompletedScoped(pool, ctx);
      res.json({ completed_orders: rows });
    } catch (err) {
      handleErrorWithStatus(res, err);
    }
  });

  // Phase 4.2 — Order event timeline (audit log)
  router.get('/:id/events', verifyToken, async (req, res) => {
    const orderId = req.params.id;

    if (!isUuid(orderId)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }

    try {
      // Removed dangerous logging (Phase 9.1.B)
      const ctx = await resolveActorContext(req);
      const managerScope = isManagerScope(ctx.role);

      const visibleOrder = await pool.query(
        `SELECT id, table_id, created_by_user_id
         FROM orders
         WHERE id = $1
           AND restaurant_id = $2
         LIMIT 1`,
        [orderId, ctx.restaurantId]
      );

      if (visibleOrder.rowCount === 0) {
        return res.status(404).json({ error: 'Order not found or unauthorized' });
      }

      if (!managerScope) {
        const row = visibleOrder.rows[0];

        if (ctx.role === 'Employee') {
          const hasAssignment = await employeeHasActiveTableAssignment({
            pool,
            restaurantId: ctx.restaurantId,
            tableId: row.table_id,
            userId: ctx.userId,
          });

          if (!hasAssignment) {
            return res.status(404).json({ error: 'Order not found or unauthorized' });
          }
        } else if (ctx.role === 'Customer') {
          if (row.created_by_user_id !== ctx.userId) {
            return res.status(404).json({ error: 'Order not found or unauthorized' });
          }
        } else {
          return res.status(404).json({ error: 'Order not found or unauthorized' });
        }
      }

      const rows = await OrdersQ.getOrderEventsScoped(pool, orderId, ctx.restaurantId);
      return res.status(200).json({ events: rows });
    } catch (err) {
      handleErrorWithStatus(res, err);
    }
  });

  // Get single order by id

// QUICK only: append items to an existing financially untouched OPEN or SENT order.
// Item mutation is not a lifecycle transition, so no order_events row is
// written by this endpoint.
router.post('/:id/items', verifyToken, async (req, res) => {
  const client = await pool.connect();

  try {
    const ctx = await resolveActor(pool, req);

    if (!isOperationalScope(ctx.role)) {
      return res.status(403).json({
        error: 'staff_required',
      });
    }

    const submittedItems = req.body?.items;

    if (!Array.isArray(submittedItems) || submittedItems.length === 0) {
      return res.status(400).json({
        error: 'items_required',
      });
    }

    await client.query('BEGIN');

    const orderResult = await client.query(
      `SELECT
         id,
         restaurant_id,
         table_id,
         check_id,
         created_by_user_id,
         status,
         type,
         subtotal_cents,
         tax_cents,
         tip_cents,
         total_cents,
         paid_cents,
         comped_cents
       FROM orders
       WHERE id = $1
         AND restaurant_id = $2
       FOR UPDATE`,
      [req.params.id, ctx.restaurantId]
    );

    if (orderResult.rowCount !== 1) {
      await client.query('ROLLBACK');
      return res.status(404).json({
        error: 'order_not_found',
      });
    }

    const order = orderResult.rows[0];

    const visible = await assertOrderVisible(order, ctx);

    if (visible !== true) {
      await client.query('ROLLBACK');
      return res.status(403).json({
        error: 'order_not_visible',
      });
    }

    if (
      order.type !== 'QUICK' ||
      order.table_id !== null ||
      order.check_id !== null
    ) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'quick_order_required',
      });
    }

    if (order.status !== 'OPEN' && order.status !== 'SENT') {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'quick_order_not_appendable',
      });
    }

    if (
      Number(order.paid_cents || 0) !== 0 ||
      Number(order.comped_cents || 0) !== 0
    ) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'quick_order_financially_touched',
      });
    }

    const existingItemsResult = await client.query(
      `SELECT
         oi.id AS order_item_id,
         oi.menu_item_id,
         oi.quantity,
         oim.group_id,
         oim.option_id,
         oim.quantity AS modifier_quantity
       FROM order_items oi
       LEFT JOIN order_item_modifiers oim
         ON oim.order_item_id = oi.id
        AND oim.restaurant_id = oi.restaurant_id
       WHERE oi.order_id = $1
         AND oi.restaurant_id = $2
       ORDER BY oi.id ASC, oim.id ASC`,
      [order.id, ctx.restaurantId]
    );

    const existingById = new Map();

    for (const row of existingItemsResult.rows) {
      let existing = existingById.get(row.order_item_id);

      if (!existing) {
        existing = {
          menu_item_id: row.menu_item_id,
          quantity: Number(row.quantity),
          modifiers: [],
        };

        existingById.set(row.order_item_id, existing);
      }

      if (row.group_id !== null && row.option_id !== null) {
        existing.modifiers.push({
          group_id: row.group_id,
          option_id: row.option_id,
          quantity: Number(row.modifier_quantity || 1),
        });
      }
    }

    const existingItems = Array.from(existingById.values());
    const combinedItems = [...existingItems, ...submittedItems];

    const q = async (_step, sql, params) => client.query(sql, params);

    const combinedPricing = await calculateCanonicalOrderPricing({
      query: q,
      restaurantId: ctx.restaurantId,
      items: combinedItems,
    });

    const addedPricing = await calculateCanonicalOrderPricing({
      query: q,
      restaurantId: ctx.restaurantId,
      items: submittedItems,
    });

    for (const item of addedPricing.normalizedItems) {
      const itemInsert = await client.query(
        `INSERT INTO order_items (
           restaurant_id,
           order_id,
           menu_item_id,
           name_snapshot,
           unit_price_cents_snapshot,
           quantity,
           line_total_cents
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id`,
        [
          ctx.restaurantId,
          order.id,
          item.menu_item_id,
          item.name_snapshot,
          item.unit_price_cents_snapshot,
          item.quantity,
          (item.unit_price_cents_snapshot + item.modifier_total_cents) *
            item.quantity,
        ]
      );

      const orderItemId = itemInsert.rows[0].id;

      for (const modifier of item.modifiers) {
        await client.query(
          `INSERT INTO order_item_modifiers (
             restaurant_id,
             order_item_id,
             group_id,
             option_id,
             group_name_snapshot,
             option_name_snapshot,
             price_delta_cents_snapshot,
             quantity
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            ctx.restaurantId,
            orderItemId,
            modifier.group_id,
            modifier.option_id,
            modifier.group_name_snapshot,
            modifier.option_name_snapshot,
            modifier.price_delta_cents_snapshot,
            modifier.quantity,
          ]
        );
      }
    }

    const updatedOrderResult = await client.query(
      `UPDATE orders
       SET subtotal_cents = $1,
           tax_cents = $2,
           tip_cents = $3,
           total_cents = $4
       WHERE id = $5
         AND restaurant_id = $6
       RETURNING
         id,
         restaurant_id,
         table_id,
         check_id,
         created_by_user_id,
         status,
         type,
         subtotal_cents,
         tax_cents,
         tip_cents,
         total_cents,
         paid_cents,
         comped_cents`,
      [
        combinedPricing.subtotal_cents,
        combinedPricing.tax_cents,
        combinedPricing.tip_cents,
        combinedPricing.total_cents,
        order.id,
        ctx.restaurantId,
      ]
    );

    await client.query('COMMIT');

    return res.status(200).json({
      order: updatedOrderResult.rows[0],
      items_added: addedPricing.normalizedItems.length,
    });
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {
      // Preserve original error.
    }

    return handleErrorWithStatus(res, err);
  } finally {
    client.release();
  }
});


  router.get('/:id', verifyToken, async (req, res) => {
    const orderId = req.params.id;

    if (!isUuid(orderId)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }

    try {
      const ctx = await resolveActorContext(req);
      const managerScope = isManagerScope(ctx.role);

      const scopedOrderRows = await pool.query(
        `SELECT *
         FROM orders
         WHERE id = $1
           AND restaurant_id = $2
         LIMIT 1`,
        [orderId, ctx.restaurantId]
      );

      const order = scopedOrderRows.rows?.[0] || null;

      if (!order) {
        return res.status(404).json({ error: 'Order not found or unauthorized' });
      }

      if (!managerScope) {
        if (ctx.role === 'Customer') {
          if (order.created_by_user_id !== ctx.userId) {
            return res.status(404).json({ error: 'Order not found or unauthorized' });
          }
        } else if (ctx.role === 'Employee') {
          const visibleToEmployee =
            await assertOrderVisible(order, ctx);

          if (!visibleToEmployee) {
            return res.status(404).json({ error: 'Order not found or unauthorized' });
          }
        } else {
          return res.status(404).json({ error: 'Order not found or unauthorized' });
        }
      }

      const items = await pool.query(
        `SELECT
           oi.menu_item_id,
           oi.name_snapshot AS name,
           oi.quantity,
           oi.unit_price_cents_snapshot AS unit_price_cents,
           oi.line_total_cents,
           COALESCE(
             (
               SELECT json_agg(
                 json_build_object(
                   'group_id', oim.group_id,
                   'option_id', oim.option_id,
                   'group_name', oim.group_name_snapshot,
                   'option_name', oim.option_name_snapshot,
                   'price_delta_cents', oim.price_delta_cents_snapshot,
                   'quantity', oim.quantity
                 )
                 ORDER BY oim.created_at ASC NULLS LAST, oim.id ASC
               )
               FROM order_item_modifiers oim
               WHERE oim.order_item_id = oi.id
                 AND oim.restaurant_id = $2
             ),
             '[]'::json
           ) AS modifiers
         FROM order_items oi
         WHERE oi.order_id = $1
           AND oi.restaurant_id = $2
         ORDER BY oi.created_at ASC NULLS LAST, oi.id ASC`,
        [orderId, ctx.restaurantId]
      );

      order.items = items.rows || [];

      return res.status(200).json({ order });
    } catch (err) {
      handleErrorWithStatus(res, err);
    }
  });

  // Phase 6.4 — POS payment capture (Option B)
  // Marks an order as fully paid so it can transition OPEN -> SENT.
  // This does NOT process a card charge; it records that payment has been collected by staff.
  router.put('/:id/pay', verifyToken, async (req, res) => {
    const orderId = req.params.id;
    const payment_method = typeof req.body?.payment_method === 'string' ? req.body.payment_method : null;

    if (!isUuid(orderId)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }

    if (!payment_method || !allowedPaymentMethod.includes(payment_method)) {
      return res.status(400).json({ error: "Invalid or missing 'payment_method' (cash|card)" });
    }

    try {
      const ctx = await resolveActorContext(req);

      if (!isOperationalScope(ctx.role)) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      const managerScope = isManagerScope(ctx.role);
      const params = managerScope ? [orderId, ctx.restaurantId] : [orderId, ctx.restaurantId, ctx.userId];
      const userPred = managerScope ? '' : ' AND created_by_user_id = $3';

      // QUICK orders use an authoritative transactional settlement path.
      // Non-QUICK orders continue through the legacy payment behavior below.
      const quickProbe = await pool.query(
        `SELECT type
         FROM orders
         WHERE id = $1
           AND restaurant_id = $2${userPred}
         LIMIT 1`,
        params
      );

      if (quickProbe.rowCount === 0) {
        return res.status(404).json({
          error: 'Order not found or unauthorized',
        });
      }

      if (quickProbe.rows[0].type === 'QUICK') {
        if (payment_method === 'card') {
          return res.status(409).json({
            error:
              'Quick card payments must use Stripe settlement.',
          });
        }

        const client = await pool.connect();

        try {
          await client.query('BEGIN');

          const locked = await client.query(
            `SELECT
               id,
               restaurant_id,
               type,
               status,
               total_cents,
               paid_cents,
               comped_cents,
               created_by_user_id
             FROM orders
             WHERE id = $1
               AND restaurant_id = $2${userPred}
             FOR UPDATE`,
            params
          );

          if (locked.rowCount === 0) {
            await client.query('ROLLBACK');

            return res.status(404).json({
              error: 'Order not found or unauthorized',
            });
          }

          const row = locked.rows[0];

          if (row.type !== 'QUICK') {
            throw new Error(
              'QUICK settlement invariant failed: order type changed.'
            );
          }

          const totalCents =
            Number.isInteger(row.total_cents)
              ? row.total_cents
              : Number(row.total_cents) || 0;

          const paidCents =
            Number.isInteger(row.paid_cents)
              ? row.paid_cents
              : Number(row.paid_cents) || 0;

          const compedCents =
            Number.isInteger(row.comped_cents)
              ? row.comped_cents
              : Number(row.comped_cents) || 0;

          const remainingCents = Math.max(
            0,
            totalCents - paidCents - compedCents
          );

          // Idempotent retry / already-settled path.
          if (remainingCents <= 0) {
            await client.query('COMMIT');

            return res.status(200).json({
              order_id: row.id,
              payment_method,
              amount_paid_cents: 0,
              paid_cents: paidCents,
              comped_cents: compedCents,
              total_cents: totalCents,
              status: row.status,
              payment_state: 'PAID',
              amount_owed_cents: 0,
              is_noop: true,
            });
          }

          if (row.status !== 'OPEN') {
            await client.query('ROLLBACK');

            return res.status(409).json({
              error:
                'Quick order must be OPEN before settlement.',
            });
          }

          const updated = await client.query(
            `UPDATE orders
             SET paid_cents = paid_cents + $2
             WHERE id = $1
             RETURNING
               id,
               restaurant_id,
               status,
               total_cents,
               paid_cents,
               comped_cents`,
            [row.id, remainingCents]
          );

          const paymentMeta = {
            amount_cents: remainingCents,
            payment_method,
            order_id: row.id,
          };

          await client.query(
            `INSERT INTO order_events (
               order_id,
               restaurant_id,
               event_type,
               from_status,
               to_status,
               actor_type,
               actor_role,
               actor_user_id,
               actor_firebase_uid,
               idempotency_key,
               meta
             ) VALUES (
               $1,
               $2,
               'PAYMENT_RECORDED',
               NULL,
               NULL,
               'USER',
               $3,
               $4,
               NULL,
               NULL,
               $5::jsonb
             )`,
            [
              row.id,
              row.restaurant_id,
              normalizeRoleForDb(ctx.role),
              ctx.userId,
              JSON.stringify(paymentMeta),
            ]
          );

          const transitioned = await client.query(
            `UPDATE orders
             SET status = 'SENT',
                 sent_at = COALESCE(sent_at, NOW())
             WHERE id = $1
               AND status = 'OPEN'
             RETURNING
               id,
               status,
               total_cents,
               paid_cents,
               comped_cents`,
            [row.id]
          );

          if (transitioned.rowCount !== 1) {
            throw new Error(
              'QUICK settlement failed to transition OPEN order to SENT.'
            );
          }

          await client.query(
            `INSERT INTO order_events (
               order_id,
               restaurant_id,
               event_type,
               from_status,
               to_status,
               actor_type,
               actor_role,
               actor_user_id,
               actor_firebase_uid,
               idempotency_key,
               meta
             ) VALUES (
               $1,
               $2,
               'STATUS_CHANGED',
               'OPEN',
               'SENT',
               'USER',
               $3,
               $4,
               NULL,
               NULL,
               $5::jsonb
             )`,
            [
              row.id,
              row.restaurant_id,
              normalizeRoleForDb(ctx.role),
              ctx.userId,
              JSON.stringify({
                reason: 'PAYMENT_SETTLED',
                payment_method,
                order_id: row.id,
              }),
            ]
          );

          await client.query('COMMIT');

          const finalOrder = transitioned.rows[0];

          return res.status(200).json({
            order_id: row.id,
            payment_method,
            amount_paid_cents: remainingCents,
            paid_cents: finalOrder.paid_cents,
            comped_cents: finalOrder.comped_cents,
            total_cents: finalOrder.total_cents,
            status: finalOrder.status,
            payment_state: 'PAID',
            amount_owed_cents: 0,
            is_noop: false,
          });
        } catch (error) {
          try {
            await client.query('ROLLBACK');
          } catch {
            // Preserve the original settlement error.
          }

          throw error;
        } finally {
          client.release();
        }
      }

      // Only allow paying an order that exists. We also enforce "fully paid" semantics here.
      const cur = await pool.query(
        `SELECT id, status, total_cents, paid_cents
         FROM orders
         WHERE id = $1
           AND restaurant_id = $2${userPred}
         LIMIT 1`,
        params
      );

      if (cur.rowCount === 0) {
        return res.status(404).json({ error: 'Order not found or unauthorized' });
      }

      const row = cur.rows[0];
      const total_cents = Number.isInteger(row.total_cents) ? row.total_cents : 0;
      const paid_cents = Number.isInteger(row.paid_cents) ? row.paid_cents : 0;

      // If already fully paid, treat as idempotent success.
      if (paid_cents >= total_cents && total_cents >= 0) {
        return res.status(200).json({
          order_id: row.id,
          total_cents,
          paid_cents,
          payment_method,
          is_noop: true,
        });
      }

      // Do not allow paying cancelled orders.
      if (String(row.status).toUpperCase() === 'CANCELLED') {
        return res.status(409).json({ error: 'Cannot pay a cancelled order' });
      }

      const updParams = managerScope ? [orderId, ctx.restaurantId] : [orderId, ctx.restaurantId, ctx.userId];
      const updUserPred = managerScope ? '' : ' AND created_by_user_id = $3';

      const upd = await pool.query(
        `UPDATE orders
         SET paid_cents = total_cents
         WHERE id = $1
           AND restaurant_id = $2${updUserPred}
         RETURNING id, total_cents, paid_cents`,
        updParams
      );

      if (upd.rowCount === 0) {
        return res.status(404).json({ error: 'Order not found or unauthorized' });
      }

      const out = upd.rows[0];

      return res.status(200).json({
        order_id: out.id,
        total_cents: out.total_cents,
        paid_cents: out.paid_cents,
        payment_method,
        is_noop: false,
      });
    } catch (err) {
      handleErrorWithStatus(res, err);
    }
  });

  // Update order status (authoritative)
  router.put('/:id/status', verifyToken, async (req, res) => {
    const { status } = req.body;
    const orderId = req.params.id;

    if (!isUuid(orderId)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }

    if (!allowedStatus.includes(status)) {
      return res.status(400).json({ error: 'Invalid status value' });
    }

    try {
      const ctx = await resolveActorContext(req);
      const managerScope = isManagerScope(ctx.role);

      // Phase 28 — Manager overrides are manager-only.
      // Allowed non-manager transitions:
      // OPEN -> SENT (only when fully paid)
      // SENT -> READY (Kitchen authority)
      // Recall transitions are manager-only and must not be available to staff:
      // SENT -> OPEN
      // READY -> OPEN
      // READY -> SENT
      if (!managerScope) {
        const requestedStatus = String(status || '').toUpperCase();

        // Enforce per-order visibility + transition gating from backend truth.
        const cur = await pool.query(
          `SELECT id, status, total_cents, paid_cents, created_by_user_id, table_id,
                  order_origin, check_id, type
           FROM orders
           WHERE id = $1 AND restaurant_id = $2
           LIMIT 1`,
          [orderId, ctx.restaurantId]
        );

        if (cur.rowCount === 0) {
          return res.status(404).json({ error: 'Order not found or unauthorized' });
        }

        const row = cur.rows[0];
        const fromStatus = String(row.status || '').toUpperCase();

        const visibleToActor =
          await assertOrderVisible(row, ctx);

        req.logEvent?.('debug', {
          at: 'orders.routes',
          event: 'order.status_visibility_evaluated',
          requestId: req.requestId || null,
          visibleToActor,
        });

        if (!visibleToActor) {
          return res.status(404).json({ error: 'Order not found or unauthorized' });
        }

        const allowedStaffTransitions = {
          OPEN: new Set(['SENT']),
          SENT: new Set(['READY']),
        };

        const allowedNext = allowedStaffTransitions[fromStatus] || new Set();
        if (!allowedNext.has(requestedStatus)) {
          return res.status(409).json({
            error: 'Invalid status transition',
            order_id: orderId,
            previous_state: fromStatus,
            requested_state: requestedStatus,
          });
        }

        if (fromStatus === 'OPEN' && requestedStatus === 'SENT') {
          const total = Number.isInteger(row.total_cents) ? row.total_cents : 0;
          const paid = Number.isInteger(row.paid_cents) ? row.paid_cents : 0;

          const orderType = String(row.type || '').toUpperCase();

          const isStaffTableOrder =
            row.order_origin === 'STAFF' &&
            row.table_id != null &&
            row.check_id == null &&
            orderType !== 'QUICK';

          const isStaffBarOrder =
            row.order_origin === 'STAFF' &&
            row.check_id != null &&
            row.table_id == null;

          const isStaffQuickOrder =
            row.order_origin === 'STAFF' &&
            orderType === 'QUICK' &&
            row.table_id == null &&
            row.check_id == null;

          const isStaffContingencyOrder =
            isStaffTableOrder ||
            isStaffBarOrder ||
            isStaffQuickOrder;

          if (!isStaffContingencyOrder && !(paid >= total && total >= 0)) {
            return res.status(409).json({ error: 'Order must be fully paid before sending' });
          }
        }
      }

      const out = await OrdersLifecycle.transitionOrderStatus(pool, {
        orderId,
        restaurantId: ctx.restaurantId,
        nextStatus: String(status).toUpperCase(),
        actor: ctx,
        meta: {
          source: 'orders.routes.putStatus',
          reason: req.body?.meta?.reason,
        },
      });

      if (out?.notFound) {
        return res.status(404).json({ error: 'Order not found or unauthorized' });
      }

      if (out?.invalidTransition) {
        return res.status(409).json({
          error: 'Invalid status transition',
          order_id: out.order_id,
          previous_state: out.previous_state,
          requested_state: out.requested_state,
        });
      }

      return res.status(200).json({
        order_id: out.order_id,
        previous_state: out.previous_state,
        current_state: out.current_state,
        sent_at: out.sent_at,
        ready_at: out.ready_at,
        closed_at: out.closed_at,
        recalled_at: out.recalled_at,
        is_noop: out.is_noop,
      });
    } catch (err) {
      handleErrorWithStatus(res, err);
    }
  });

  // Priority update (manager-only)
  router.put('/:id/priority', verifyToken, async (req, res) => {
    const { priority } = req.body;
    const orderId = req.params.id;

    if (!isUuid(orderId)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }

    if (!allowedPriority.includes(priority)) {
      return res.status(400).json({ error: 'Invalid priority value' });
    }

    try {
      const ctx = await resolveActorContext(req);
      if (!isManagerScope(ctx.role)) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      const result = await pool.query(
        `UPDATE orders
         SET priority = $1
         WHERE id = $2
           AND restaurant_id = $3
         RETURNING *`,
        [priority, orderId, ctx.restaurantId]
      );

      if (result.rowCount === 0) {
        return res.status(404).json({ error: 'Order not found or unauthorized' });
      }

      return res.json({ order: result.rows[0] });
    } catch (err) {
      handleErrorWithStatus(res, err);
    }
  });

  return router;
};