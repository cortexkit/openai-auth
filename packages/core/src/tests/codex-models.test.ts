import { expect, test } from 'bun:test'
import { codexOAuthModelListed } from '../codex-models'

test.each([
  'gpt-6-luna-healthcare',
  'gpt-6-astra-healthcare',
  'gpt-6.1-sol-healthcare',
  'gpt-6.2-astra-healthcare',
  'gpt-6.2-sol-healthcare',
  'gpt-5.6-cyber',
  'gpt-6-cyber',
  'gpt-6-2',
  'gpt-62',
])('does not list the ChatGPT-refused API id %s', (apiId) => {
  expect(codexOAuthModelListed(apiId)).toBe(false)
})

test.each([
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gpt-6-sol',
  'gpt-6-astra',
  'gpt-6-luna',
  'gpt-6.1-sol',
  'gpt-6.1-terra',
  'gpt-6.2-sol',
  'gpt-6.2-astra',
  'gpt-6.3-astra',
])('lists the served ChatGPT API id %s', (apiId) => {
  expect(codexOAuthModelListed(apiId)).toBe(true)
})

test('requires a named suffix for bare major versions but not decimal versions', () => {
  expect(codexOAuthModelListed('gpt-7')).toBe(false)
  expect(codexOAuthModelListed('gpt-7.1')).toBe(true)
  expect(codexOAuthModelListed('gpt-7.1-2')).toBe(false)
})
