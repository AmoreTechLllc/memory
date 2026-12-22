import { t, type Static } from 'elysia'
import { _selectUsers } from './db'
import { viablePodProviders } from './enums'
import { createSchemaFactory } from 'drizzle-typebox'
import { posts, postsView, users } from '../db/schema'

const {createSelectSchema} = createSchemaFactory({typeboxInstance: t})

// Auth
// SignIn
// The standard error body every app route returns.
export const apiErrorBody = t.Object({
  error: t.Object({
    code: t.String(),
    message: t.String(),
    details: t.Optional(t.Unknown()),
  }),
})

export const signinBody = t.Object({
  username: t.String({ minLength: 1, maxLength: 256, description: 'Username, or the email address used at sign-up' }),
  password: t.String({ minLength: 1, maxLength: 1024 }),
  providerEndpoint: viablePodProviders
})
export type SignInBody = Static<typeof signinBody>

export const signinResponse = t.Object({
  token: t.String({ description: 'Session token: send it as Authorization: Bearer <token>' }),
  expiresAt: t.String({ format: 'date-time', description: 'When the session token stops working' }),
  user: t.Object({
    id: t.Number(),
    name: t.String(),
    webId: t.String(),
    email: t.String(),
    providerEndpoint: t.String(),
    atprotoDid: t.Union([t.String(), t.Null()]),
    atprotoHandle: t.Union([t.String(), t.Null()]),
    role: t.Union([t.Literal('user'), t.Literal('moderator'), t.Literal('admin')], {
      description: 'What the account may do; admin screens are shown only to admins',
    }),
  })
})
export type SignInResponse = Static<typeof signinResponse>

export const oidcExchangeBody = t.Object({
  accessToken: t.String(),
  webId: t.String({ format: 'uri' }),
  providerEndpoint: viablePodProviders,
  name: t.Optional(t.String()),
  email: t.Optional(t.String())
})
export type OidcExchangeBody = Static<typeof oidcExchangeBody>

export const oidcPrepareBody = t.Object({
  providerEndpoint: viablePodProviders,
  redirectUri: t.String({ format: 'uri' }),
  state: t.String(),
  codeChallenge: t.String()
})
export type OidcPrepareBody = Static<typeof oidcPrepareBody>

export const oidcPrepareResponse = t.Object({
  authorizationUrl: t.String({ format: 'uri' }),
  clientId: t.String()
})
export type OidcPrepareResponse = Static<typeof oidcPrepareResponse>

export const oidcCallbackBody = t.Object({
  providerEndpoint: viablePodProviders,
  redirectUri: t.String({ format: 'uri' }),
  clientId: t.String(),
  code: t.String(),
  codeVerifier: t.String()
})
export type OidcCallbackBody = Static<typeof oidcCallbackBody>

export const signUpBody = t.Object({
  username: t.String({ minLength: 1, maxLength: 64, description: 'Lowercase letters, numbers, - and _' }),
  password: t.String({ minLength: 8, maxLength: 1024, description: 'At least 8 characters' }),
  email: t.String({ minLength: 3, maxLength: 320 }),
  providerEndpoint: viablePodProviders
})
export type SignUpBody = Static<typeof signUpBody>

// Users
export const selectUser = createSelectSchema(users)

// Posts
export const selectPost = createSelectSchema(postsView)
export type SelectPost = {
  id: number;
  content: string;
  hashtags: string[];
  isPublic: boolean;
  createdAt: string;
  objectUri?: string | null;
  canonicalUrl?: string | null;
  postType: 'note' | 'article';
  name?: string | null;
  summary?: string | null;
  /** Marked sensitive (ActivityPub `sensitive`). */
  sensitive?: boolean;
  authorId: number;
  author: {
    id: number;
    name: string;
    webId: string;
  };
}
