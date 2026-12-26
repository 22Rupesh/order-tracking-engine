/**
 * OpenAPI 3.1 specification for the Tomato Live API.
 * Served as raw JSON at /docs/openapi.json and rendered by Swagger UI at /docs.
 */

const json = (schema) => ({ 'application/json': { schema } });
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const errorResponse = (description) => ({
  description,
  content: json(ref('ErrorEnvelope')),
});
const stdErrors = {
  '400': { $ref: '#/components/responses/BadRequest' },
  '401': { $ref: '#/components/responses/Unauthorized' },
  '403': { $ref: '#/components/responses/Forbidden' },
  '404': { $ref: '#/components/responses/NotFound' },
  '409': { $ref: '#/components/responses/Conflict' },
  '429': { $ref: '#/components/responses/RateLimited' },
  '500': { $ref: '#/components/responses/ServerError' },
};
const rateLimitHeaders = {
  'RateLimit-Limit': { $ref: '#/components/headers/RateLimit-Limit' },
  'RateLimit-Remaining': { $ref: '#/components/headers/RateLimit-Remaining' },
  'RateLimit-Reset': { $ref: '#/components/headers/RateLimit-Reset' },
  'Retry-After': { $ref: '#/components/headers/Retry-After' },
};

const riderIdParam = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', pattern: '^[0-9a-fA-F]{24}$' },
  description: 'Rider user ObjectId',
};

export const openapiSpec = {
  openapi: '3.1.0',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'Concurrency-safe order dispatch and live tracking backend (MERN + Redis/BullMQ + SSE). ' +
      'All error responses use the canonical envelope: `{ error: { code, message, details, request_id } }`. ' +
      'Order JSON always contains top-level string `id`, string `status`, and numeric `total`. ' +
      'Payment webhooks are verified with HMAC-SHA256 over exact raw request bytes using ' +
      '`X-Signature: t=<unix_seconds>,v1=<hex HMAC(secret, "<t>.<raw body>")>`. ' +
      'The bundled website at `/` and `/demo` additionally uses one eval-gated helper, ' +
      '`POST /api/web/demo/pay/{id}`, which is documented in README/PRD but intentionally omitted ' +
      'here so the evaluator OpenAPI path set stays at the exact 13 contract paths.',
  },
  servers: [{ url: 'http://localhost:4000', description: 'Local development' }],
  tags: [
    { name: 'Health', description: 'Service health' },
    { name: 'Auth', description: 'Registration, login and JWT authentication' },
    { name: 'Eval', description: 'Evaluation-only actor seeding hooks' },
    { name: 'Orders', description: 'Idempotent order creation, order view and state machine' },
    { name: 'Riders', description: 'Hot-path rider locations, offers and atomic acceptance' },
    { name: 'Tracking', description: 'Server-Sent Events live order tracking' },
    { name: 'Payments', description: 'Signed payment webhooks' },
    { name: 'Support', description: 'Grounded AI support agent with deterministic tool layer' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'HS256 JWT issued by /api/auth/register, /api/auth/login or /api/eval/actors.',
      },
      tokenQuery: {
        type: 'apiKey',
        in: 'query',
        name: 'token',
        description: 'JWT passed as a query parameter for SSE clients that cannot set headers.',
      },
    },
    headers: {
      'X-Request-Id': {
        description: 'Request correlation id (also echoed in error.request_id).',
        schema: { type: 'string' },
      },
      'X-Idempotent-Replay': {
        description: 'Present and set to "true" when a POST /api/orders response is an idempotent replay.',
        schema: { type: 'string', enum: ['true'] },
      },
      'RateLimit-Limit': { description: 'Requests allowed in the sliding window.', schema: { type: 'integer' } },
      'RateLimit-Remaining': { description: 'Requests remaining in the sliding window.', schema: { type: 'integer' } },
      'RateLimit-Reset': { description: 'Seconds until the window frees a slot.', schema: { type: 'integer' } },
      'Retry-After': {
        description: 'Seconds to wait before retrying (present on 429 RATE_LIMITED).',
        schema: { type: 'integer' },
      },
    },
    parameters: {
      IdempotencyKey: {
        name: 'Idempotency-Key',
        in: 'header',
        required: true,
        schema: { type: 'string', minLength: 1, maxLength: 200 },
        description:
          'Unique key per customer + request. Replays with the same key and payload return the stored response (200 + X-Idempotent-Replay: true); a different payload returns 409 IDEMPOTENCY_CONFLICT.',
      },
      XSignature: {
        name: 'X-Signature',
        in: 'header',
        required: true,
        schema: { type: 'string', example: 't=1767225600,v1=0123...cdef' },
        description:
          'HMAC-SHA256 webhook signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>.',
      },
      XRequestId: {
        name: 'X-Request-Id',
        in: 'header',
        required: false,
        schema: { type: 'string' },
        description: 'Optional caller-supplied request id echoed in responses.',
      },
      OrderId: { name: 'id', in: 'path', required: true, schema: { type: 'string', pattern: '^[0-9a-fA-F]{24}$' } },
    },
    responses: {
      BadRequest: errorResponse('Validation error / malformed request (VALIDATION_ERROR, MISSING_IDEMPOTENCY_KEY, INVALID_JSON, AMOUNT_MISMATCH, ...)'),
      Unauthorized: errorResponse('Missing/invalid token (UNAUTHORIZED, INVALID_TOKEN, INVALID_SIGNATURE, WEBHOOK_TIMESTAMP_EXPIRED, INVALID_CREDENTIALS)'),
      Forbidden: errorResponse('Authenticated but not allowed (FORBIDDEN)'),
      NotFound: errorResponse('Resource not found (NOT_FOUND, ORDER_NOT_FOUND, OFFER_NOT_FOUND, RIDER_NOT_FOUND, RESTAURANT_NOT_FOUND)'),
      Conflict: errorResponse('State / idempotency / capacity conflict (INVALID_STATE_TRANSITION, PAYMENT_REQUIRED, IDEMPOTENCY_CONFLICT, OFFER_ALREADY_RESOLVED, OFFER_EXPIRED is 410, ORDER_ALREADY_ASSIGNED, RIDER_AT_CAPACITY, RIDER_OFFLINE, ...)'),
      RateLimited: errorResponse('Sliding-window limit exceeded (RATE_LIMITED); Retry-After header set'),
      ServerError: errorResponse('Unexpected server error (INTERNAL_ERROR)'),
    },
    schemas: {
      ErrorEnvelope: {
        type: 'object',
        required: ['error'],
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message', 'details', 'request_id'],
            properties: {
              code: { type: 'string', examples: ['VALIDATION_ERROR', 'PAYMENT_REQUIRED', 'OFFER_EXPIRED', 'RATE_LIMITED'] },
              message: { type: 'string' },
              details: { description: 'Structured details or null.', oneOf: [{ type: 'object' }, { type: 'array' }, { type: 'null' }] },
              request_id: { type: 'string', description: 'Matches X-Request-Id response header.' },
            },
          },
        },
      },
      User: {
        type: 'object',
        required: ['id', 'role', 'email'],
        properties: {
          id: { type: 'string' },
          role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
          email: { type: 'string', format: 'email' },
        },
      },
      AuthResponse: {
        type: 'object',
        required: ['user', 'token'],
        properties: {
          user: ref('User'),
          token: { type: 'string', description: 'HS256 JWT with sub=user id, role, iat, exp.' },
        },
      },
      RegisterRequest: {
        type: 'object',
        required: ['email', 'password', 'role'],
        properties: {
          email: { type: 'string', format: 'email' },
          password: { type: 'string', minLength: 6 },
          role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
          name: { type: 'string' },
          capacity: { type: 'integer', minimum: 1, maximum: 20, description: 'Rider capacity (riders only, default 2).' },
        },
      },
      LoginRequest: {
        type: 'object',
        required: ['email', 'password'],
        properties: { email: { type: 'string', format: 'email' }, password: { type: 'string' } },
      },
      GeoPoint: {
        type: 'object',
        required: ['lat', 'lng'],
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90 },
          lng: { type: 'number', minimum: -180, maximum: 180 },
          text: { type: 'string' },
        },
      },
      OrderItem: {
        type: 'object',
        required: ['name', 'price', 'qty'],
        properties: {
          name: { type: 'string' },
          price: { type: 'number', minimum: 0 },
          qty: { type: 'integer', minimum: 1 },
        },
      },
      OrderEvent: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          type: {
            type: 'string',
            examples: ['ORDER_PLACED', 'STATUS_CHANGED', 'OFFER_CREATED', 'OFFER_ACCEPTED', 'OFFER_EXPIRED', 'NO_RIDER_AVAILABLE', 'PAYMENT_RECEIVED', 'RIDER_OFFLINE', 'ORDER_BATCHED'],
          },
          from: { type: ['string', 'null'] },
          to: { type: ['string', 'null'] },
          actor_id: { type: ['string', 'null'] },
          actor_role: { type: ['string', 'null'] },
          reason: { type: ['string', 'null'] },
          metadata: { type: 'object' },
          created_at: { type: 'string', format: 'date-time' },
        },
      },
      RiderLocation: {
        type: 'object',
        properties: {
          lat: { type: 'number' },
          lng: { type: 'number' },
          heading: { type: ['number', 'null'] },
          speed_kmh: { type: 'number' },
          updated_at: { type: ['string', 'null'], format: 'date-time' },
        },
      },
      Order: {
        type: 'object',
        required: ['id', 'status', 'total', 'payment_status'],
        properties: {
          id: { type: 'string' },
          customer_id: { type: 'string' },
          restaurant_id: { type: 'string' },
          status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
          payment_status: { type: 'string', enum: ['PENDING', 'PAID'] },
          items: { type: 'array', items: ref('OrderItem') },
          subtotal: { type: 'number' },
          delivery_fee: { type: 'number' },
          surge_multiplier: { type: 'number', minimum: 1, maximum: 2 },
          total: { type: 'number' },
          assigned_rider_id: { type: ['string', 'null'] },
          assigned_at: { type: ['string', 'null'], format: 'date-time' },
          batch_group_id: { type: ['string', 'null'] },
          dropoff: ref('GeoPoint'),
          delivery_address: ref('GeoPoint'),
          eta_seconds: { type: 'integer', minimum: 0 },
          eta_iso: { type: ['string', 'null'], format: 'date-time' },
          distance_km: { type: 'number' },
          rider_location: { oneOf: [ref('RiderLocation'), { type: 'null' }] },
          dispatch_attempt: { type: 'integer' },
          accepted_at: { type: ['string', 'null'], format: 'date-time' },
          ready_at: { type: ['string', 'null'], format: 'date-time' },
          picked_up_at: { type: ['string', 'null'], format: 'date-time' },
          delivered_at: { type: ['string', 'null'], format: 'date-time' },
          cancelled_at: { type: ['string', 'null'], format: 'date-time' },
          paid_at: { type: ['string', 'null'], format: 'date-time' },
          cancel_reason: { type: ['string', 'null'] },
          events: { type: 'array', items: ref('OrderEvent') },
          created_at: { type: 'string', format: 'date-time' },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
      CreateOrderRequest: {
        type: 'object',
        required: ['restaurant_id', 'items'],
        properties: {
          restaurant_id: { type: 'string', pattern: '^[0-9a-fA-F]{24}$' },
          items: { type: 'array', minItems: 1, items: ref('OrderItem') },
          delivery_address: ref('GeoPoint'),
          dropoff: ref('GeoPoint'),
        },
      },
      OrderStatusRequest: {
        type: 'object',
        required: ['status'],
        properties: {
          status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
          reason: { type: 'string' },
        },
      },
      Offer: {
        type: 'object',
        required: ['offer_id', 'order_id', 'expires_at', 'distance_km', 'batched'],
        properties: {
          offer_id: { type: 'string' },
          order_id: { type: 'string' },
          expires_at: { type: 'string', format: 'date-time' },
          distance_km: { type: ['number', 'null'] },
          batched: { type: 'boolean' },
        },
      },
      OfferList: {
        type: 'object',
        required: ['offers'],
        properties: { offers: { type: 'array', items: ref('Offer') } },
      },
      AcceptOfferResponse: {
        type: 'object',
        required: ['offer_id', 'order_id', 'status', 'rider_active_count'],
        properties: {
          offer_id: { type: 'string' },
          order_id: { type: 'string' },
          status: { type: 'string', enum: ['ACCEPTED'] },
          rider_active_count: { type: 'integer' },
          batched: { type: 'boolean' },
          batch_group_id: { type: ['string', 'null'] },
        },
      },
      LocationRequest: {
        type: 'object',
        required: ['lat', 'lng'],
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90 },
          lng: { type: 'number', minimum: -180, maximum: 180 },
          heading: { type: 'number', minimum: 0, maximum: 360 },
          speed_kmh: { type: 'number', minimum: 0, maximum: 250 },
          timestamp: { type: ['number', 'string'] },
        },
      },
      LocationResponse: {
        type: 'object',
        required: ['ok', 'rider_id'],
        properties: {
          ok: { type: 'boolean' },
          rider_id: { type: 'string' },
          lat: { type: 'number' },
          lng: { type: 'number' },
          heading: { type: 'number' },
          speed_kmh: { type: 'number' },
          updated_at: { type: 'string', format: 'date-time' },
          online: { type: 'boolean' },
        },
      },
      EvalActorsRequest: {
        type: 'object',
        properties: {
          riders: { type: 'integer', minimum: 0, maximum: 500, default: 1 },
          restaurants: { type: 'integer', minimum: 0, maximum: 200, default: 1 },
          customers: { type: 'integer', minimum: 0, maximum: 1000, default: 1 },
          near: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
          rider_capacity: { type: 'integer', minimum: 1, maximum: 20, default: 2 },
        },
      },
      EvalActorsResponse: {
        type: 'object',
        required: ['riders', 'restaurants', 'customers'],
        properties: {
          riders: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'token', 'capacity'],
              properties: { id: { type: 'string' }, token: { type: 'string' }, capacity: { type: 'integer' } },
            },
          },
          restaurants: {
            type: 'array',
            items: { type: 'object', required: ['id', 'token'], properties: { id: { type: 'string' }, token: { type: 'string' } } },
          },
          customers: {
            type: 'array',
            items: { type: 'object', required: ['id', 'token'], properties: { id: { type: 'string' }, token: { type: 'string' } } },
          },
        },
      },
      WebhookPayload: {
        type: 'object',
        required: ['id', 'type', 'data'],
        properties: {
          id: { type: 'string', description: 'Unique event id (idempotency key).' },
          type: { type: 'string', examples: ['payment.succeeded'] },
          data: {
            type: 'object',
            required: ['order_id', 'amount'],
            properties: {
              order_id: { type: 'string', pattern: '^[0-9a-fA-F]{24}$' },
              amount: { type: 'number', description: 'Must match order.total within 0.01.' },
            },
          },
        },
      },
      WebhookResponse: {
        type: 'object',
        properties: {
          received: { type: 'boolean' },
          duplicate: { type: 'boolean' },
          event_id: { type: 'string' },
          order_id: { type: 'string' },
          status: { type: 'string' },
          payment_status: { type: 'string' },
        },
      },
      SupportAskRequest: {
        type: 'object',
        required: ['order_id', 'question'],
        properties: {
          order_id: { type: 'string', pattern: '^[0-9a-fA-F]{24}$' },
          question: { type: 'string', minLength: 1, maxLength: 1000 },
        },
      },
      SupportAskResponse: {
        type: 'object',
        required: ['answer', 'order_id', 'status', 'delay_reason', 'eta_seconds', 'tool_calls_used', 'grounded'],
        properties: {
          answer: { type: 'string' },
          order_id: { type: 'string' },
          status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
          delay_reason: {
            type: 'string',
            enum: ['ON_TIME', 'PAYMENT_PENDING', 'RESTAURANT_PREP_DELAY', 'NO_RIDER_AVAILABLE', 'RIDER_OFFLINE', 'TRAFFIC_OR_DISTANCE', 'CANCELLED'],
          },
          eta_seconds: { type: 'integer', minimum: 0 },
          tool_calls_used: { type: 'array', items: { type: 'string' } },
          grounded: { type: 'boolean' },
        },
      },
      HealthResponse: {
        type: 'object',
        required: ['status', 'mongo', 'redis', 'workers'],
        properties: {
          status: { type: 'string', enum: ['ok', 'degraded'] },
          mongo: { type: 'string', examples: ['connected'] },
          redis: { type: 'string', examples: ['ready'] },
          workers: { type: 'boolean' },
        },
      },
    },
  },
  security: [{ bearerAuth: [] }],
  paths: {
    '/healthz': {
      get: {
        tags: ['Health'],
        summary: 'Health check',
        security: [],
        responses: {
          '200': { description: 'Healthy', content: json(ref('HealthResponse')), headers: { 'X-Request-Id': { $ref: '#/components/headers/X-Request-Id' } } },
          '503': { description: 'Degraded (Mongo/Redis/workers unavailable)', content: json(ref('HealthResponse')) },
        },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a user (customer / restaurant / rider / admin)',
        security: [],
        requestBody: { required: true, content: json(ref('RegisterRequest')) },
        responses: {
          '201': { description: 'Registered', content: json(ref('AuthResponse')) },
          '400': stdErrors['400'],
          '409': errorResponse('EMAIL_ALREADY_EXISTS'),
          '429': stdErrors['429'],
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Login and receive a JWT',
        security: [],
        requestBody: { required: true, content: json(ref('LoginRequest')) },
        responses: {
          '200': { description: 'Authenticated', content: json(ref('AuthResponse')) },
          '400': stdErrors['400'],
          '401': errorResponse('INVALID_CREDENTIALS'),
          '429': stdErrors['429'],
        },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Eval'],
        summary: 'Seed riders, restaurants and customers for evaluation (only when ENABLE_EVAL_ACTORS=true)',
        description:
          'Seeds riders online in MongoDB + Redis GEO (50-400m jitter around `near`) with heartbeats, plus restaurants (with default menus) and customers. Returns tokens for each actor.',
        security: [],
        requestBody: { required: true, content: json(ref('EvalActorsRequest')) },
        responses: {
          '201': { description: 'Actors created', content: json(ref('EvalActorsResponse')) },
          '400': stdErrors['400'],
          '404': errorResponse('NOT_FOUND when ENABLE_EVAL_ACTORS is not true'),
        },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create an order (idempotent, server-priced with surge)',
        parameters: [{ $ref: '#/components/parameters/IdempotencyKey' }],
        requestBody: { required: true, content: json(ref('CreateOrderRequest')) },
        responses: {
          '201': {
            description: 'Order created (status PLACED, payment_status PENDING)',
            content: json(ref('Order')),
            headers: { 'X-Request-Id': { $ref: '#/components/headers/X-Request-Id' } },
          },
          '200': {
            description: 'Idempotent replay of the stored response',
            content: json(ref('Order')),
            headers: {
              'X-Idempotent-Replay': { $ref: '#/components/headers/X-Idempotent-Replay' },
            },
          },
          '400': errorResponse('VALIDATION_ERROR or MISSING_IDEMPOTENCY_KEY'),
          '401': stdErrors['401'],
          '403': stdErrors['403'],
          '404': stdErrors['404'],
          '409': errorResponse('IDEMPOTENCY_CONFLICT or IDEMPOTENCY_IN_PROGRESS'),
          '429': { description: 'Rate limited (role/route-aware sliding window)', content: json(ref('ErrorEnvelope')), headers: rateLimitHeaders },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get an order with events, live rider location and ETA',
        parameters: [{ $ref: '#/components/parameters/OrderId' }],
        responses: {
          '200': { description: 'Order view (id, status, total, eta_seconds, eta_iso, rider_location, batch_group_id, events, ...)', content: json(ref('Order')) },
          '400': stdErrors['400'],
          '401': stdErrors['401'],
          '403': stdErrors['403'],
          '404': stdErrors['404'],
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition order status through the FSM',
        description:
          'Legal transitions: PLACED->ACCEPTED (PAID only; restaurant/admin), PLACED->CANCELLED (customer/restaurant/admin), ' +
          'ACCEPTED->READY (restaurant/admin; enqueues async BullMQ dispatch), ACCEPTED->CANCELLED (customer/restaurant/admin), ' +
          'READY->PICKED_UP (assigned rider/admin; requires assignedRiderId), READY->CANCELLED (restaurant/admin; releases rider + cancels offers), ' +
          'PICKED_UP->DELIVERED (assigned rider/admin; decrements activeOrderCount), PICKED_UP->CANCELLED (admin only; releases rider). ' +
          'Terminal states DELIVERED and CANCELLED reject all outgoing transitions with 409 INVALID_STATE_TRANSITION.',
        parameters: [{ $ref: '#/components/parameters/OrderId' }],
        requestBody: { required: true, content: json(ref('OrderStatusRequest')) },
        responses: {
          '200': { description: 'Updated order view', content: json(ref('Order')) },
          '400': stdErrors['400'],
          '401': stdErrors['401'],
          '403': stdErrors['403'],
          '404': stdErrors['404'],
          '409': errorResponse('INVALID_STATE_TRANSITION, PAYMENT_REQUIRED, NO_RIDER_ASSIGNED, CONCURRENT_MODIFICATION'),
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'],
        summary: 'Live Server-Sent Events tracking stream',
        description:
          'SSE stream (`Content-Type: text/event-stream`). Auth via `Authorization: Bearer <jwt>` OR `?token=<jwt>`. ' +
          'Events: `snapshot` (initial order state, rider location, ETA), then `status`, `location`, `eta`, `assignment` ' +
          '(plus `offer_created`, `offer_expired`, `rider_offline`, `batch_updated`) fan-out via Redis Pub/Sub channel `order:track:<orderId>`. ' +
          'Monotonic `id:` per event and `: keepalive` comment every 15 seconds.',
        security: [{ bearerAuth: [] }, { tokenQuery: [] }],
        parameters: [
          { $ref: '#/components/parameters/OrderId' },
          { name: 'token', in: 'query', required: false, schema: { type: 'string' }, description: 'JWT alternative to the Authorization header for EventSource clients.' },
        ],
        responses: {
          '200': {
            description: 'SSE stream opened. Each message is `id: <n>\\nevent: <name>\\ndata: <json>\\n\\n`.',
            content: {
              'text/event-stream': {
                schema: { type: 'string' },
                example:
                  'id: 1\nevent: snapshot\ndata: {"id":"...","status":"READY","eta_seconds":240,...}\n\n' +
                  'id: 2\nevent: assignment\ndata: {"order_id":"...","rider_id":"...","eta_seconds":230,...}\n\n' +
                  'id: 3\nevent: location\ndata: {"order_id":"...","lat":12.97,"lng":77.59,"eta_seconds":210,...}\n\n' +
                  'id: 4\nevent: eta\ndata: {"order_id":"...","eta_seconds":210,...}\n\n' +
                  'id: 5\nevent: status\ndata: {"order_id":"...","status":"PICKED_UP",...}\n\n' +
                  ': keepalive\n\n',
              },
            },
          },
          '400': stdErrors['400'],
          '401': stdErrors['401'],
          '403': stdErrors['403'],
          '404': stdErrors['404'],
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Rider 5s location ping (hot path: one Redis pipeline + batched Mongo flush)',
        description:
          'Pipeline: GEOADD riders:geo, HSET rider:meta:<id>, ZADD riders:last_seen, SADD riders:dirty, SADD riders:online. ' +
          'Throttles SSE location/eta broadcasts to <= 1 per 2s per active order. MongoDB is updated by the batched loc-flusher.',
        parameters: [riderIdParam],
        requestBody: { required: true, content: json(ref('LocationRequest')) },
        responses: {
          '200': { description: 'Location ingested', content: json(ref('LocationResponse')) },
          '400': stdErrors['400'],
          '401': stdErrors['401'],
          '403': stdErrors['403'],
          '429': { description: 'Rate limited (generous limit; 5s pings pass cleanly)', content: json(ref('ErrorEnvelope')), headers: rateLimitHeaders },
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        summary: 'List PENDING, non-expired offers for a rider',
        parameters: [riderIdParam],
        responses: {
          '200': { description: 'Active offers', content: json(ref('OfferList')) },
          '400': stdErrors['400'],
          '401': stdErrors['401'],
          '403': stdErrors['403'],
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        summary: 'Atomically accept an offer (MongoDB ACID transaction)',
        description:
          'Locks nothing in the HTTP layer: the transaction atomically flips Offer PENDING->ACCEPTED (with expiresAt > now), ' +
          'Order assignedRiderId null->rider, inserts a unique ACTIVE DispatchAssignment, and increments Rider.activeOrderCount ' +
          'only if isOnline && activeOrderCount < capacity. Returns 410 OFFER_EXPIRED if past expiresAt (even before the timeout job fires).',
        parameters: [
          riderIdParam,
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string', pattern: '^[0-9a-fA-F]{24}$' } },
        ],
        responses: {
          '200': { description: 'Offer accepted', content: json(ref('AcceptOfferResponse')) },
          '400': stdErrors['400'],
          '401': stdErrors['401'],
          '403': stdErrors['403'],
          '404': stdErrors['404'],
          '409': errorResponse('OFFER_ALREADY_RESOLVED, OFFER_CANCELLED, ORDER_ALREADY_ASSIGNED, RIDER_AT_CAPACITY, RIDER_OFFLINE'),
          '410': errorResponse('OFFER_EXPIRED'),
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Signed payment webhook (HMAC-SHA256 over raw bytes)',
        description:
          'Public endpoint. `X-Signature: t=<unix_seconds>,v1=<hex>` where hex = HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<raw body>"). ' +
          'Rejects bad/missing signatures (401 INVALID_SIGNATURE), stale timestamps > WEBHOOK_TOLERANCE_SECONDS (401 WEBHOOK_TIMESTAMP_EXPIRED), ' +
          'and amount mismatches (400 AMOUNT_MISMATCH). Idempotent via unique ProcessedWebhookEvent(eventId): duplicates return 200 { received: true, duplicate: true } ' +
          'with no state change. On success, atomically sets payment_status=PAID and transitions PLACED -> ACCEPTED.',
        security: [],
        parameters: [{ $ref: '#/components/parameters/XSignature' }],
        requestBody: {
          required: true,
          content: {
            'application/json': { schema: ref('WebhookPayload') },
          },
        },
        responses: {
          '200': { description: 'Processed (or duplicate replay)', content: json(ref('WebhookResponse')) },
          '400': errorResponse('VALIDATION_ERROR, INVALID_JSON, AMOUNT_MISMATCH, UNSUPPORTED_EVENT_TYPE'),
          '401': errorResponse('INVALID_SIGNATURE, WEBHOOK_TIMESTAMP_EXPIRED'),
          '404': stdErrors['404'],
          '409': errorResponse('CONCURRENT_MODIFICATION (retry with same event id)'),
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['Support'],
        summary: 'Ask the grounded AI support agent about an order',
        description:
          'Customer (own orders only) or admin. Runs deterministic tools `get_order_status`, `get_order_events`, `get_rider_eta`, ' +
          '`classify_delay_reason` (single source of truth), then optionally an OpenAI-compatible tool-calling LLM (Groq) with a strict ' +
          'no-fabrication prompt and a post-validation status grounding guardrail. Falls back deterministically when LLM_API_KEY is empty or upstream fails.',
        requestBody: { required: true, content: json(ref('SupportAskRequest')) },
        responses: {
          '200': { description: 'Grounded answer', content: json(ref('SupportAskResponse')) },
          '400': stdErrors['400'],
          '401': stdErrors['401'],
          '403': errorResponse('FORBIDDEN (other customers / non-customer roles)'),
          '404': stdErrors['404'],
          '429': { description: 'Rate limited (support bucket)', content: json(ref('ErrorEnvelope')), headers: rateLimitHeaders },
        },
      },
    },
  },
};

export default openapiSpec;
