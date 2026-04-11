-- Migration: Add severity column to hazard_reports
-- Run this in the Supabase SQL Editor

ALTER TABLE hazard_reports ADD COLUMN IF NOT EXISTS severity integer DEFAULT 2 CHECK (severity IN (1, 2, 3));
