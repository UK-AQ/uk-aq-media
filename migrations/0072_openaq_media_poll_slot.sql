-- One durable reservation for the latest normal OpenAQ Media polling slot.
-- Retries and operator-authorised scans do not acquire or advance this slot.
CREATE TABLE media_openaq_poll_slot (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  slot_start_ms INTEGER NOT NULL CHECK (slot_start_ms >= 0)
) STRICT;
