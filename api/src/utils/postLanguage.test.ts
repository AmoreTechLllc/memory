import { expect, test } from 'bun:test'
import { languageOfApObject, languageOfAtRecord, languageTag } from './postLanguage'
import { atPostRecord, editedAtPostRecord } from '../services/atPostRecord'
import { profileLanguage, withProfileLanguage } from '../profileLanguage'

test('a language is a BCP 47 tag in its usual spelling', () => {
  expect(['en', 'pt-br', 'zh_hant', 'EN'].map(languageTag)).toEqual(['en', 'pt-BR', 'zh-Hant', 'en'])
  expect(['', 'und', 'not a language', '__proto__', 'e'.repeat(40), 5, null].map(languageTag)).toEqual(Array(7).fill(null))
})

test('the language of a fediverse post is the one its content is in', () => {
  expect(languageOfApObject({ content: 'Hola', contentMap: { es: 'Hola' } })).toBe('es')
  expect(languageOfApObject({ content: 'Hola', contentMap: { en: 'Hello', es: 'Hola' } })).toBe('es')
  expect(languageOfApObject({ content: 'Salut', contentMap: { en: 'Hello', es: 'Hola' } })).toBeNull()
  expect(languageOfApObject({ content: 'Hola', contentMap: ['es'] })).toBeNull()
  expect(languageOfApObject({ content: 'Hola' })).toBeNull()
})

test('the language of a Bluesky post is the first valid one it names, and an edit keeps, changes or drops it', () => {
  expect(languageOfAtRecord({ langs: ['', 'pt-BR', 'en'] })).toBe('pt-BR')
  expect([{}, null, { langs: 'en' }].map(languageOfAtRecord)).toEqual([null, null, null])
  const record = atPostRecord({ text: 'Hola', createdAt: new Date(0), language: 'es' })
  expect(record.langs).toEqual(['es'])
  expect(atPostRecord({ text: 'Hola', createdAt: new Date(0) })).not.toHaveProperty('langs')
  expect(editedAtPostRecord(record, { text: 'Hola!' }).langs).toEqual(['es'])
  expect(editedAtPostRecord(record, { text: 'Hi', language: 'en' }).langs).toEqual(['en'])
  expect(editedAtPostRecord(record, { text: 'Hi', language: null })).not.toHaveProperty('langs')
})

test('the account language is read and set on the Pod profile, which otherwise stays as it was', () => {
  const actor = { id: 'https://pod.example/alice', name: 'Alice', 'http://schema.org/knowsLanguage': 'fr' }
  expect(profileLanguage(actor)).toBe('fr')
  expect(profileLanguage({ 'schema:knowsLanguage': ['es', 'fr'] })).toBe('es')
  expect(profileLanguage({})).toBeNull()
  expect(withProfileLanguage(actor, 'es')).toEqual({ id: actor.id, name: 'Alice', 'schema:knowsLanguage': 'es' })
})
