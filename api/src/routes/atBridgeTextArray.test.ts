import { describe, expect, test } from 'bun:test'
import { PgDialect } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { sqlTextArray } from './atBridge'

const dialect = new PgDialect()

describe('sqlTextArray', () => {
  test('passes each value as its own parameter inside ARRAY[...]', () => {
    const query = dialect.sqlToQuery(sql`x = ANY(${sqlTextArray(['https://a.example/u/1', 'https://b.example/u/2'])})`)
    expect(query.sql).toBe('x = ANY(ARRAY[$1, $2]::text[])')
    expect(query.params).toEqual(['https://a.example/u/1', 'https://b.example/u/2'])
  })

  test('works for a single value, which a spread array could not', () => {
    const query = dialect.sqlToQuery(sql`x = ANY(${sqlTextArray(['https://a.example/u/1'])})`)
    expect(query.sql).toBe('x = ANY(ARRAY[$1]::text[])')
  })

  test('is an empty text array for no values', () => {
    expect(dialect.sqlToQuery(sqlTextArray([])).sql).toBe('ARRAY[]::text[]')
  })
})
