CREATE TABLE IF NOT EXISTS delivery_settings (
    property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
    outlet_id UUID NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    origin_latitude NUMERIC(10, 7),
    origin_longitude NUMERIC(10, 7),
    delivery_radius_km NUMERIC(7, 2) NOT NULL DEFAULT 4 CHECK (delivery_radius_km > 0 AND delivery_radius_km <= 100),
    delivery_fee NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (delivery_fee >= 0),
    average_rider_speed_kmh NUMERIC(5, 2) NOT NULL DEFAULT 18 CHECK (average_rider_speed_kmh > 0 AND average_rider_speed_kmh <= 100),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (property_id, outlet_id),
    CONSTRAINT delivery_settings_outlet_property_fk
      FOREIGN KEY (property_id, outlet_id) REFERENCES outlets(property_id, id) ON DELETE CASCADE,
    CONSTRAINT delivery_settings_origin_pair CHECK (
      (origin_latitude IS NULL AND origin_longitude IS NULL) OR
      (origin_latitude BETWEEN -90 AND 90 AND origin_longitude BETWEEN -180 AND 180)
    )
);

CREATE TABLE IF NOT EXISTS delivery_order_number_counters (
    outlet_id UUID PRIMARY KEY REFERENCES outlets(id) ON DELETE CASCADE,
    next_number BIGINT NOT NULL DEFAULT 1 CHECK (next_number > 0)
);

CREATE TABLE IF NOT EXISTS delivery_orders (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
    outlet_id UUID NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
    order_number VARCHAR(20) NOT NULL,
    idempotency_key VARCHAR(120) NOT NULL,
    tracking_token_hash CHAR(64) NOT NULL,
    customer_name VARCHAR(160) NOT NULL CHECK (LENGTH(BTRIM(customer_name)) > 0),
    customer_phone VARCHAR(40) NOT NULL,
    delivery_address TEXT NOT NULL CHECK (LENGTH(BTRIM(delivery_address)) > 0),
    apartment_or_landmark VARCHAR(240),
    dropoff_latitude NUMERIC(10, 7) NOT NULL CHECK (dropoff_latitude BETWEEN -90 AND 90),
    dropoff_longitude NUMERIC(10, 7) NOT NULL CHECK (dropoff_longitude BETWEEN -180 AND 180),
    delivery_distance_km NUMERIC(8, 3) NOT NULL CHECK (delivery_distance_km >= 0),
    subtotal NUMERIC(12, 2) NOT NULL CHECK (subtotal >= 0),
    delivery_fee NUMERIC(12, 2) NOT NULL CHECK (delivery_fee >= 0),
    total NUMERIC(12, 2) NOT NULL CHECK (total > 0),
    status VARCHAR(32) NOT NULL DEFAULT 'awaiting_payment'
      CHECK (status IN (
        'awaiting_payment', 'pending_review', 'awaiting_substitution',
        'accepted', 'preparing', 'ready_for_pickup', 'picked_up',
        'arrived', 'delivered', 'declined'
      )),
    payment_status VARCHAR(16) NOT NULL DEFAULT 'pending'
      CHECK (payment_status IN ('pending', 'paid', 'failed', 'exception')),
    payment_transaction_code VARCHAR(80),
    prep_estimate_minutes INTEGER CHECK (prep_estimate_minutes BETWEEN 1 AND 360),
    estimated_ready_at TIMESTAMPTZ,
    accepted_at TIMESTAMPTZ,
    prep_started_at TIMESTAMPTZ,
    ready_at TIMESTAMPTZ,
    picked_up_at TIMESTAMPTZ,
    arrived_at TIMESTAMPTZ,
    delivered_at TIMESTAMPTZ,
    declined_at TIMESTAMPTZ,
    assigned_rider_id UUID REFERENCES users(id) ON DELETE SET NULL,
    decline_reason VARCHAR(500),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_delivery_order_number UNIQUE (outlet_id, order_number),
    CONSTRAINT uq_delivery_order_idempotency UNIQUE (outlet_id, idempotency_key),
    CONSTRAINT delivery_order_tracking_token_unique UNIQUE (tracking_token_hash),
    CONSTRAINT delivery_order_outlet_property_fk
      FOREIGN KEY (property_id, outlet_id) REFERENCES outlets(property_id, id) ON DELETE CASCADE,
    CONSTRAINT delivery_order_total_matches_lines CHECK (total = subtotal + delivery_fee),
    CONSTRAINT delivery_order_payment_before_review CHECK (
      status NOT IN (
        'pending_review', 'awaiting_substitution', 'accepted', 'preparing',
        'ready_for_pickup', 'picked_up', 'arrived', 'delivered'
      ) OR payment_status = 'paid'
    )
);

CREATE INDEX IF NOT EXISTS idx_delivery_orders_outlet_status_created
    ON delivery_orders (outlet_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_delivery_orders_rider_active
    ON delivery_orders (assigned_rider_id, status, created_at DESC)
    WHERE assigned_rider_id IS NOT NULL AND status IN ('accepted', 'preparing', 'ready_for_pickup', 'picked_up', 'arrived');

CREATE TABLE IF NOT EXISTS delivery_order_lines (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_id UUID NOT NULL REFERENCES delivery_orders(id) ON DELETE CASCADE,
    original_item_id UUID REFERENCES items(id) ON DELETE SET NULL,
    original_item_name VARCHAR(255) NOT NULL,
    original_unit_price NUMERIC(12, 2) NOT NULL CHECK (original_unit_price >= 0),
    item_id UUID REFERENCES items(id) ON DELETE SET NULL,
    item_name VARCHAR(255) NOT NULL,
    unit_price NUMERIC(12, 2) NOT NULL CHECK (unit_price >= 0),
    quantity NUMERIC(12, 3) NOT NULL CHECK (quantity > 0),
    prep_station VARCHAR(20) NOT NULL CHECK (prep_station IN ('kitchen', 'bar')),
    instructions VARCHAR(500),
    line_status VARCHAR(24) NOT NULL DEFAULT 'active'
      CHECK (line_status IN ('active', 'unavailable', 'substitution_offered', 'substituted', 'removed')),
    offered_item_id UUID REFERENCES items(id) ON DELETE SET NULL,
    offered_item_name VARCHAR(255),
    offered_unit_price NUMERIC(12, 2),
    substitution_response VARCHAR(16)
      CHECK (substitution_response IN ('pending', 'accepted', 'declined')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT delivery_order_line_offer_state CHECK (
      (line_status = 'substitution_offered' AND offered_item_name IS NOT NULL AND substitution_response IN ('pending', 'declined')) OR
      (line_status <> 'substitution_offered')
    )
);

CREATE INDEX IF NOT EXISTS idx_delivery_order_lines_order
    ON delivery_order_lines (order_id, created_at);

CREATE TABLE IF NOT EXISTS delivery_order_events (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
    outlet_id UUID NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
    order_id UUID NOT NULL REFERENCES delivery_orders(id) ON DELETE CASCADE,
    actor_type VARCHAR(16) NOT NULL CHECK (actor_type IN ('customer', 'staff', 'rider', 'system')),
    actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    event_type VARCHAR(40) NOT NULL,
    customer_message VARCHAR(500),
    event_data JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT delivery_order_event_outlet_property_fk
      FOREIGN KEY (property_id, outlet_id) REFERENCES outlets(property_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_delivery_order_events_timeline
    ON delivery_order_events (order_id, created_at);

CREATE TABLE IF NOT EXISTS delivery_order_kots (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
    outlet_id UUID NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
    order_id UUID NOT NULL REFERENCES delivery_orders(id) ON DELETE CASCADE,
    station VARCHAR(20) NOT NULL CHECK (station IN ('kitchen', 'bar')),
    status VARCHAR(20) NOT NULL DEFAULT 'new'
      CHECK (status IN ('new', 'accepted', 'preparing', 'ready')),
    lines JSONB NOT NULL CHECK (jsonb_typeof(lines) = 'array'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_delivery_order_kot_station UNIQUE (order_id, station),
    CONSTRAINT delivery_order_kot_outlet_property_fk
      FOREIGN KEY (property_id, outlet_id) REFERENCES outlets(property_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_delivery_order_kots_active
    ON delivery_order_kots (outlet_id, created_at)
    WHERE status <> 'ready';

CREATE TABLE IF NOT EXISTS delivery_rider_locations (
    order_id UUID PRIMARY KEY REFERENCES delivery_orders(id) ON DELETE CASCADE,
    property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
    outlet_id UUID NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
    rider_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    latitude NUMERIC(10, 7) NOT NULL CHECK (latitude BETWEEN -90 AND 90),
    longitude NUMERIC(10, 7) NOT NULL CHECK (longitude BETWEEN -180 AND 180),
    accuracy_m NUMERIC(8, 2) CHECK (accuracy_m >= 0),
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT delivery_location_outlet_property_fk
      FOREIGN KEY (property_id, outlet_id) REFERENCES outlets(property_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS delivery_sms_outbox (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
    outlet_id UUID NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
    order_id UUID NOT NULL REFERENCES delivery_orders(id) ON DELETE CASCADE,
    event_id UUID NOT NULL REFERENCES delivery_order_events(id) ON DELETE CASCADE,
    recipient_phone VARCHAR(40) NOT NULL,
    message TEXT NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    provider_reference VARCHAR(160),
    last_error VARCHAR(500),
    sent_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_delivery_sms_event UNIQUE (event_id),
    CONSTRAINT delivery_sms_outlet_property_fk
      FOREIGN KEY (property_id, outlet_id) REFERENCES outlets(property_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_delivery_sms_outbox_retry
    ON delivery_sms_outbox (status, created_at)
    WHERE status IN ('pending', 'failed');

ALTER TABLE daraja_payments
    ADD COLUMN IF NOT EXISTS delivery_order_id UUID REFERENCES delivery_orders(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_daraja_payments_delivery_order
    ON daraja_payments (delivery_order_id, created_at DESC)
    WHERE delivery_order_id IS NOT NULL;

ALTER TABLE delivery_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_order_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_order_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_order_kots ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_rider_locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_sms_outbox ENABLE ROW LEVEL SECURITY;

CREATE POLICY delivery_settings_tenant_isolation ON delivery_settings
    FOR ALL USING (property_id IN (SELECT get_current_user_property_ids()))
    WITH CHECK (property_id IN (SELECT get_current_user_property_ids()));

CREATE POLICY delivery_orders_tenant_isolation ON delivery_orders
    FOR ALL USING (property_id IN (SELECT get_current_user_property_ids()))
    WITH CHECK (property_id IN (SELECT get_current_user_property_ids()));

CREATE POLICY delivery_order_lines_tenant_isolation ON delivery_order_lines
    FOR ALL USING (order_id IN (
      SELECT id FROM delivery_orders
      WHERE property_id IN (SELECT get_current_user_property_ids())
    ))
    WITH CHECK (order_id IN (
      SELECT id FROM delivery_orders
      WHERE property_id IN (SELECT get_current_user_property_ids())
    ));

CREATE POLICY delivery_order_events_tenant_isolation ON delivery_order_events
    FOR ALL USING (property_id IN (SELECT get_current_user_property_ids()))
    WITH CHECK (property_id IN (SELECT get_current_user_property_ids()));

CREATE POLICY delivery_order_kots_tenant_isolation ON delivery_order_kots
    FOR ALL USING (property_id IN (SELECT get_current_user_property_ids()))
    WITH CHECK (property_id IN (SELECT get_current_user_property_ids()));

CREATE POLICY delivery_rider_locations_tenant_isolation ON delivery_rider_locations
    FOR ALL USING (property_id IN (SELECT get_current_user_property_ids()))
    WITH CHECK (property_id IN (SELECT get_current_user_property_ids()));

CREATE POLICY delivery_sms_outbox_tenant_isolation ON delivery_sms_outbox
    FOR ALL USING (property_id IN (SELECT get_current_user_property_ids()))
    WITH CHECK (property_id IN (SELECT get_current_user_property_ids()));
