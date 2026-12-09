const express = require('express');
const { Pool } = require('pg');

const app = express();
const port = Number(process.env.PORT || 3001);

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
  database: process.env.DB_NAME || 'coupon_db',
});

app.use(express.json({ limit: '32kb' }));

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function sendError(res, status, error, message) {
  return res.status(status).json({ success: false, error, message });
}

function sendOutcome(res, outcome) {
  res.set(outcome.headers);
  return res.status(outcome.status).json(outcome.body);
}

async function storeOutcome(client, idempotencyKey, outcome) {
  await client.query(
    `INSERT INTO idempotency_keys
       (idempotency_key, status_code, response_headers, response_body)
     VALUES ($1, $2, $3::jsonb, $4::jsonb)`,
    [
      idempotencyKey,
      outcome.status,
      JSON.stringify(outcome.headers),
      JSON.stringify(outcome.body),
    ],
  );
}

async function rollback(client) {
  try {
    await client.query('ROLLBACK');
  } catch (error) {
    console.error('Failed to roll back database transaction:', error);
  }
}

app.post('/coupons', async (req, res, next) => {
  const { code, max_redemptions, discount_percent, expires_at, type } = req.body || {};
  const normalizedType = typeof type === 'string' ? type.toUpperCase() : '';
  const expiry = typeof expires_at === 'string' ? new Date(expires_at) : null;

  if (
    !isNonEmptyString(code) ||
    code.length > 64 ||
    !Number.isInteger(max_redemptions) ||
    max_redemptions <= 0 ||
    typeof discount_percent !== 'number' ||
    !Number.isFinite(discount_percent) ||
    discount_percent < 0 ||
    discount_percent > 100 ||
    !expiry ||
    Number.isNaN(expiry.getTime()) ||
    !['STANDARD', 'STACKABLE'].includes(normalizedType)
  ) {
    return sendError(
      res,
      400,
      'invalid_coupon',
      'Provide a code, positive max_redemptions, discount_percent from 0 to 100, valid expires_at, and type STANDARD or STACKABLE.',
    );
  }

  try {
    const result = await pool.query(
      `INSERT INTO coupons
         (code, max_redemption, discount_percent, expires_at, type)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING code, max_redemption, discount_percent, expires_at, type, redeemed_count`,
      [code.trim(), max_redemptions, discount_percent, expiry.toISOString(), normalizedType],
    );
    const coupon = result.rows[0];
    return res.status(201).json({
      code: coupon.code,
      max_redemptions: coupon.max_redemption,
      discount_percent: coupon.discount_percent,
      expires_at: coupon.expires_at,
      type: coupon.type,
      redeemed_count: coupon.redeemed_count,
    });
  } catch (error) {
    if (error.code === '23505') {
      return sendError(res, 409, 'coupon_already_exists', 'A coupon with this code already exists.');
    }
    return next(error);
  }
});

app.post('/redeem', async (req, res, next) => {
  const { code, customer_id, order_id } = req.body || {};
  const idempotencyKey = req.get('Idempotency-Key');

  if (!isNonEmptyString(idempotencyKey)) {
    return sendError(res, 400, 'idempotency_key_required', 'The Idempotency-Key header is required.');
  }
  if (!isNonEmptyString(code) || !isNonEmptyString(customer_id) || !isNonEmptyString(order_id)) {
    return sendError(
      res,
      400,
      'invalid_redemption',
      'Provide non-empty code, customer_id, and order_id values.',
    );
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `idempotency:${idempotencyKey}`,
    ]);

    const prior = await client.query(
      `SELECT status_code, response_headers, response_body
       FROM idempotency_keys
       WHERE idempotency_key = $1`,
      [idempotencyKey],
    );
    if (prior.rowCount > 0) {
      const saved = prior.rows[0];
      await client.query('COMMIT');
      res.set(saved.response_headers || {});
      res.set('Idempotency-Replayed', 'true');
      return res.status(saved.status_code).json(saved.response_body);
    }

    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `order:${order_id}`,
    ]);

    const couponResult = await client.query(
      `SELECT code, max_redemption, redeemed_count, expires_at, type
       FROM coupons
       WHERE code = $1
       FOR UPDATE`,
      [code.trim()],
    );

    let outcome;
    if (couponResult.rowCount === 0) {
      outcome = {
        status: 404,
        headers: {},
        body: { success: false, error: 'unknown_code', message: 'No coupon exists with this code.' },
      };
    } else {
      const coupon = couponResult.rows[0];

      if (new Date(coupon.expires_at).getTime() <= Date.now()) {
        outcome = {
          status: 410,
          headers: {},
          body: { success: false, error: 'coupon_expired', message: 'This coupon has expired.' },
        };
      } else {
        const orderResult = await client.query(
          'SELECT redemption_id FROM redemptions WHERE order_id = $1 FOR UPDATE',
          [order_id.trim()],
        );
        if (orderResult.rowCount > 0) {
          outcome = {
            status: 409,
            headers: {},
            body: {
              success: false,
              error: 'order_already_redeemed',
              message: 'This order already has a coupon redemption.',
            },
          };
        } else {
          let alreadyUsed = false;
          if (coupon.type === 'STANDARD') {
            const usedResult = await client.query(
              `SELECT redemption_id
               FROM redemptions
               WHERE coupon_code = $1
                 AND customer_id = $2
                 AND coupon_type = 'STANDARD'
                 AND status = 'active'
               FOR UPDATE`,
              [coupon.code, customer_id.trim()],
            );
            alreadyUsed = usedResult.rowCount > 0;
          }

          if (alreadyUsed) {
            outcome = {
              status: 409,
              headers: {},
              body: {
                success: false,
                error: 'already_used',
                message: 'This customer already has an active redemption for this standard coupon.',
              },
            };
          } else if (coupon.redeemed_count >= coupon.max_redemption) {
            outcome = {
              status: 409,
              headers: {},
              body: {
                success: false,
                error: 'no_redemptions_left',
                message: 'This coupon has no redemptions remaining.',
              },
            };
          } else {
            await client.query(
              `INSERT INTO redemptions (order_id, coupon_code, customer_id, coupon_type, status)
               VALUES ($1, $2, $3, $4, 'active')`,
              [order_id.trim(), coupon.code, customer_id.trim(), coupon.type],
            );
            const updated = await client.query(
              `UPDATE coupons
               SET redeemed_count = redeemed_count + 1
               WHERE code = $1 AND redeemed_count < max_redemption
               RETURNING max_redemption, redeemed_count`,
              [coupon.code],
            );

            if (updated.rowCount !== 1) {
              throw new Error(`Redemption count could not be incremented for coupon ${coupon.code}.`);
            }

            outcome = {
              status: 200,
              headers: {},
              body: {
                success: true,
                remaining: updated.rows[0].max_redemption - updated.rows[0].redeemed_count,
              },
            };
          }
        }
      }
    }

    await storeOutcome(client, idempotencyKey, outcome);
    await client.query('COMMIT');
    return sendOutcome(res, outcome);
  } catch (error) {
    await rollback(client);
    return next(error);
  } finally {
    client.release();
  }
});

app.post('/orders/:order_id/cancel', async (req, res, next) => {
  const orderId = req.params.order_id;
  if (!isNonEmptyString(orderId)) {
    return sendError(res, 400, 'invalid_order_id', 'A non-empty order_id is required.');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `order:${orderId}`,
    ]);

    const redemptionResult = await client.query(
      `SELECT redemption_id, coupon_code, status
       FROM redemptions
       WHERE order_id = $1
       FOR UPDATE`,
      [orderId],
    );

    if (redemptionResult.rowCount === 0) {
      await client.query('COMMIT');
      return res.json({ success: true, cancelled: false, message: 'No redemption exists for this order.' });
    }

    const redemption = redemptionResult.rows[0];
    if (redemption.status === 'cancelled') {
      await client.query('COMMIT');
      return res.json({ success: true, cancelled: false, message: 'This redemption was already cancelled.' });
    }

    await client.query('SELECT code FROM coupons WHERE code = $1 FOR UPDATE', [
      redemption.coupon_code,
    ]);
    const updatedCoupon = await client.query(
      `UPDATE coupons
       SET redeemed_count = redeemed_count - 1
       WHERE code = $1 AND redeemed_count > 0
       RETURNING code`,
      [redemption.coupon_code],
    );
    if (updatedCoupon.rowCount !== 1) {
      throw new Error(`Cannot refund redemption slot for coupon ${redemption.coupon_code}.`);
    }

    await client.query(
      `UPDATE redemptions
       SET status = 'cancelled'
       WHERE redemption_id = $1`,
      [redemption.redemption_id],
    );
    await client.query('COMMIT');
    return res.json({ success: true, cancelled: true });
  } catch (error) {
    await rollback(client);
    return next(error);
  } finally {
    client.release();
  }
});

app.get('/coupons/:code', async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT redeemed_count, max_redemption
       FROM coupons
       WHERE code = $1`,
      [req.params.code],
    );
    if (result.rowCount === 0) {
      return sendError(res, 404, 'unknown_code', 'No coupon exists with this code.');
    }

    const coupon = result.rows[0];
    return res.json({
      redeemed_count: coupon.redeemed_count,
      remaining: coupon.max_redemption - coupon.redeemed_count,
      max_redemptions: coupon.max_redemption,
    });
  } catch (error) {
    return next(error);
  }
});

app.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }
  if (error instanceof SyntaxError && error.status === 400 && 'body' in error) {
    return sendError(res, 400, 'invalid_json', 'Request body must be valid JSON.');
  }
  console.error('Request failed:', error);
  return sendError(res, 500, 'internal_error', 'An unexpected server error occurred.');
});

const server = app.listen(port, () => {
  console.log(`Coupon service listening on port ${port}`);
});

async function shutdown() {
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);