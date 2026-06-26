# Erisynth Koyeb Resolver 3.5.0

Requested app name: `erisynth-reaolver`.

The Docker image uses Node 22. Node 1 cannot run modern JavaScript or the current resolver toolchain.

## Playback path

```text
Main Worker asks Koyeb to resolve a track
Koyeb returns a direct ephemeral source URL and a signed proxy fallback URL
Browser tries direct playback first
Browser uses the signed Koyeb proxy only when direct playback fails
```

Cloudflare does not carry normal audio bytes.

## Koyeb service

```text
Build: Dockerfile
Root directory: koyeb-resolver
Port: 8000
Health path: /api/health
```

Required environment variables:

```text
MEDIA_RESOLVER_KEY=<long random secret shared with the main Worker>
MEDIA_PUBLIC_URL=https://<actual-koyeb-domain>.koyeb.app
ALLOWED_ORIGINS=https://erisynth.ligtas.workers.dev
```

Recommended defaults:

```text
MAX_CONCURRENT_RESOLVES=2
STREAM_CACHE_SIZE=250
PUBLIC_PROXY_TTL_SECONDS=900
```

## Routes

```text
GET  /api/health
GET  /api/stream          authenticated metadata/control response
POST /api/prefetch        authenticated resolver warming
GET  /api/audio           authenticated compatibility proxy
GET  /api/public/audio    signed short-lived compatibility proxy
```

The Free Koyeb instance scales to zero after one hour without traffic and that setting cannot be disabled. The player should tolerate a cold start instead of depending on keep-alive traffic.

## Provider and content rules

The resolver is an adapter, not a license to bypass a provider's playback rules. Configure it only for media sources and content that you are authorized to resolve and play. Prefer official embeds, previews, or direct media URLs supplied by the provider. A provider may block extracted or temporary stream URLs, change its site, add ads, require authentication, or prohibit extraction in its terms. Erisynth therefore keeps the resolver replaceable and falls back cleanly instead of treating any one provider as permanent infrastructure.
