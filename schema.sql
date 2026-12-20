-- Run this entire file in Supabase > SQL Editor > New query.
create table if not exists public.conversations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null default 'New conversation',
  messages jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists conversations_user_updated_idx
  on public.conversations(user_id, updated_at desc);
alter table public.conversations enable row level security;
drop policy if exists "Users can read own conversations" on public.conversations;
create policy "Users can read own conversations" on public.conversations
  for select to authenticated using (auth.uid() = user_id);
drop policy if exists "Users can insert own conversations" on public.conversations;
create policy "Users can insert own conversations" on public.conversations
  for insert to authenticated with check (auth.uid() = user_id);
drop policy if exists "Users can update own conversations" on public.conversations;
create policy "Users can update own conversations" on public.conversations
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "Users can delete own conversations" on public.conversations;
create policy "Users can delete own conversations" on public.conversations
  for delete to authenticated using (auth.uid() = user_id);

insert into storage.buckets (id, name, public)
values ('orbit-images', 'orbit-images', false)
on conflict (id) do nothing;
-- Images are uploaded/read by the server using the private service-role key.
