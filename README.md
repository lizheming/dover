# Dover

A douban book/music/movie/game/celebrity cover image storage deta service.

## How to Use

https://&lt;your-service&gt;.deta.app/&lt;movie|book|music|game|celebrity&gt;/&lt;subject-id&gt;.jpg

- https://&lt;your-service&gt;.deta.app/movie/35337634.jpg
- https://&lt;your-service&gt;.deta.app/book/36093928.jpg
- https://&lt;your-service&gt;.deta.app/music/24840163.jpg
- https://&lt;your-service&gt;.deta.app/game/26815212.jpg
- https://&lt;your-service&gt;.deta.app/celebrity/1041028.jpg
## Cloudflare Workers + R2

The Worker serves the same paths as above (for example, `/movie/35337634.jpg`).
It returns an existing R2 object without contacting Douban. On a miss it retrieves
the cover, saves the validated image to R2, then returns it. The
`X-Dover-Cache` response header shows `MISS` or `HIT`. The R2 bucket can
stay private; use the Worker URL, not the bucket URL, for image requests.

From a checkout with Node.js 22 or newer:

```sh
npx wrangler@4.172.1 login
npx wrangler@4.172.1 r2 bucket create dover-covers
npx wrangler@4.172.1 deploy
npx wrangler@4.172.1 secret put DOUBAN_API_KEY
```

Set the Douban API key used by your existing installation. If your Douban setup
also uses an authorization token, set it with
`npx wrangler@4.172.1 secret put AUTH_TOKEN`. R2 hits don't require either
credential. If you use a different bucket name, update `wrangler.jsonc`. When
adding a custom domain, attach it to the **Worker** so missing objects still
go through the fetch-and-store flow.

To verify, run the following command twice with the same known cover that
isn't already in your new bucket. Expect `MISS` followed by `HIT`.

```sh
curl -sS -D - -o /dev/null https://dover-r2.YOUR-SUBDOMAIN.workers.dev/movie/35337634.jpg
```

Run the local tests with `node --test`. The Node.js, Vercel and Deta entry
points are unchanged. Existing D1 objects are not automatically copied to R2.
