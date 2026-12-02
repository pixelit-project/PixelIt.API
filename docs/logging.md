# API logging

The API emits structured HTTP access events through its existing console and Seq
logger for public and admin requests. Configure `SEQ_SERVER` and, where required,
`SEQ_APIKEY` to send events to Seq. Successful responses are informational.
HTTP errors and aborted requests produce warning access events. Errors passed to
the Express error handler also produce a correlated error event.

| Field | Meaning |
| --- | --- |
| `requestId` | Server-generated ID returned in the `X-Request-ID` response header. |
| `method`, `route` | HTTP verb and matched Express route template. `(unmatched)` covers requests rejected before route matching and unknown routes. |
| `status`, `outcome` | HTTP status and `completed` or `aborted`. Status is null when no headers were sent. |
| `durationMs` | Time from request middleware entry to response completion or connection close, in milliseconds. |
| `contentLengthBytes` | Response `Content-Length` in bytes when set. Null for responses without that header. This is a declared size. |
| `sourceIP` | Client address resolved using the API's configured trusted proxies. |
| `errorCode` | Bounded error code on centralized error events, or `UNKNOWN`. |

Filter in Seq by `status >= 400`, `durationMs >= 500` or
`outcome = 'aborted'`. Search by `requestId` to correlate an access event with
its error or statistics event. Statistics events also include the selected
`versionView` and number of version rows (`versionRows`).

HTTP access events use route templates and omit query data, headers and bodies.
