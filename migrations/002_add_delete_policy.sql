-- Migration: Allow public deletes on hazard_reports
-- Run this in the Supabase SQL Editor

CREATE POLICY "Public delete access"
  ON hazard_reports FOR DELETE
  USING (true);
