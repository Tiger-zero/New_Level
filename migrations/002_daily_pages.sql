-- Keep the device's calendar date even if the page is moved, renamed or trashed.
ALTER TABLE pages ADD COLUMN daily_date date;
CREATE UNIQUE INDEX pages_daily_date ON pages(owner_id, daily_date) WHERE daily_date IS NOT NULL;
