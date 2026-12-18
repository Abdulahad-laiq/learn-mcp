-- 0019: the webhook may record what it did with an event (step 20).
--
-- applyPlanChange (src/billing/store.ts) inserts each Stripe event ID first,
-- as 'applied', so a second delivery finds it and stops. When the event then
-- turns out to be older than the last change (or names a price that isn't
-- ours), it changes that one column to say so. 0018 forgot to allow that
-- update, so a late event got a permission error (42501) instead of being
-- quietly ignored: test/billing.test.ts, "ignores an older event", caught it.
-- Only that column, and the event ID and type stay as written.
GRANT UPDATE (outcome) ON stripe_events TO stockroom_app;
