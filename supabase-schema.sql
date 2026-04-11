-- Run this in the Supabase SQL Editor to create the hazard_reports table

create table hazard_reports (
  id uuid primary key default gen_random_uuid(),
  hazard_type text not null check (hazard_type in ('rocky_sidewalk', 'construction_blockage', 'blocked_ramp', 'overgrown_tree', 'other')),
  description text,
  photo_url text,
  lat double precision not null,
  lng double precision not null,
  severity integer default 2 check (severity in (1, 2, 3)),
  created_at timestamptz default now()
);

-- Enable Row Level Security
alter table hazard_reports enable row level security;

-- Allow anyone to read reports
create policy "Public read access"
  on hazard_reports for select
  using (true);

-- Allow anyone to insert reports (anonymous reporting)
create policy "Public insert access"
  on hazard_reports for insert
  with check (true);

-- Allow anyone to delete reports (for now — no auth)
create policy "Public delete access"
  on hazard_reports for delete
  using (true);

-- Create storage bucket for hazard photos with public read access
insert into storage.buckets (id, name, public)
values ('hazard-photos', 'hazard-photos', true);

-- Allow anyone to upload to hazard-photos bucket
create policy "Public upload to hazard-photos"
  on storage.objects for insert
  with check (bucket_id = 'hazard-photos');

-- Allow anyone to read from hazard-photos bucket
create policy "Public read hazard-photos"
  on storage.objects for select
  using (bucket_id = 'hazard-photos');
