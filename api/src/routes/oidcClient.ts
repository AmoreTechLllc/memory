import Elysia from 'elysia'
import { buildOidcClientDocument } from '../services/oidcClientDocument'

/**
 * Serves the Solid OIDC client registration document for the Memory app.
 *
 * ActivityPods (and Solid OIDC compliant providers) support "client_id as URL":
 * instead of dynamic client registration the app publishes a stable JSON-LD
 * document at a well-known URL and passes that URL as the `client_id` in every
 * authorization request.  The pod provider fetches this document to verify that
 * the redirect_uri in the request is listed here.
 *
 * See: https://solidproject.org/TR/oidc#clientids-document
 * See: pod-provider/backend/config/oidc-adapter.js (Client.find handler)
 *
 * Sign-in now uses the application URI (/activitypods/app) as client_id, which
 * is what ActivityPods keys app registrations on. This document stays for
 * clients that still send the old client_id.
 */
const oidcClientPlugin = new Elysia({ prefix: '/oauth' }).get('/client.json', ({ set }) => {
  const apiUrl = (process.env.API_URL || `http://localhost:${process.env.API_PORT || 8794}`).replace(/\/$/, '')

  set.headers['Content-Type'] = 'application/ld+json'
  set.headers['Access-Control-Allow-Origin'] = '*'
  set.headers['Cache-Control'] = 'public, max-age=3600'

  return buildOidcClientDocument(`${apiUrl}/oauth/client.json`)
})

export default oidcClientPlugin
