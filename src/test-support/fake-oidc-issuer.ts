// A fake OpenID issuer for a Stalwart whose auth directory is OIDC with
// userinfo validation (infra/dev/stalwart/setup.ts with
// STALWART_OIDC_ISSUER_URL): discovery, an empty key set (tokens are opaque)
// and a userinfo that maps the bearer `tok-<local part>` to
// `<local part>@langmail.me`. files-stalwart.test.ts serves it while it runs;
// run it on its own while setup builds the directory:
//   STALWART_OIDC_ISSUER_URL=http://<docker network gateway>:9555 bun run src/test-support/fake-oidc-issuer.ts

export const TOKEN_PREFIX = 'tok-'

export const fakeOidcIssuer = (port: number, issuer: string, domain = 'langmail.me') =>
  Bun.serve({
    fetch: (req) => {
      const { pathname } = new URL(req.url)
      if (pathname === '/.well-known/openid-configuration') {
        return Response.json({
          authorization_endpoint: `${issuer}/authorize`,
          id_token_signing_alg_values_supported: ['RS256'],
          issuer,
          jwks_uri: `${issuer}/jwks`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          token_endpoint: `${issuer}/token`,
          userinfo_endpoint: `${issuer}/userinfo`,
        })
      }
      if (pathname === '/jwks') {
        return Response.json({ keys: [] })
      }
      const token = req.headers.get('authorization')?.replace('Bearer ', '') ?? ''
      if (pathname === '/userinfo' && token.startsWith(TOKEN_PREFIX)) {
        const localPart = token.slice(TOKEN_PREFIX.length)
        return Response.json({ email: `${localPart}@${domain}`, email_verified: true, name: 'E2E', sub: token })
      }
      return new Response('not found', { status: 404 })
    },
    hostname: '0.0.0.0',
    port,
  })

if (import.meta.main) {
  const issuer = process.env.STALWART_OIDC_ISSUER_URL ?? 'http://127.0.0.1:9555'
  const server = fakeOidcIssuer(Number(new URL(issuer).port || 80), issuer.replace(/\/+$/u, ''))
  console.log(`fake OIDC issuer ${issuer} listening on port ${server.port}`)
}
