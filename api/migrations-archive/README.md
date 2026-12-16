# Archived migrations

These files are kept for history only. Nothing runs them.

Before the baseline, the schema was built from two folders, `drizzle/` and
`src/db/migrations/`, applied by hand in an order nothing recorded.
`drizzle-kit migrate` could not build a fresh database from them: it failed at
`0002_out_of_band_hashtags`, and the journal left out `0016` and `0017`.

They were replaced by `drizzle/0000_baseline.sql`, generated from the schema in
`src/db/`. A fresh database built from the baseline has exactly the schema that
`drizzle-kit push` creates.

- `drizzle/`: the old Drizzle migrations and their metadata.
- `manual/`: the old hand-applied SQL files from `src/db/migrations/`.
