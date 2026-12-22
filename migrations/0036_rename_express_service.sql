-- HW-402: "express" became "same_day" in the app. Old rows move, old plugin versions still send
-- express and are mapped on the way in (src/v1/compat.ts).
UPDATE orders SET service = 'same_day' WHERE service = 'express';
UPDATE quotes SET service = 'same_day' WHERE service = 'express';
UPDATE rate_cards SET service = 'same_day' WHERE service = 'express';
UPDATE service_windows SET service = 'same_day' WHERE service = 'express';
