# Google Wallet Notifications

All endpoints are mounted under `/api/v1` and require the server-side staff key plus session-derived headers:

- `x-voone-role`: `OWNER`, `MANAGER`, `STAFF`, or `VOONE_ADMIN`
- `x-voone-clinic-id`: required unless the role is `VOONE_ADMIN`
- `x-voone-user-id`: optional, stored on notification audit rows

`OWNER` and `MANAGER` may send and configure notifications. `STAFF` may read scoped history/quota/settings but may not send or configure. POST send endpoints accept `Idempotency-Key`.

## Broadcast

`POST /api/v1/clinics/:clinicId/notifications/broadcast`

```json
{
  "header": "Autumn rewards",
  "body": "Book this week and earn double points.",
  "actionUrl": "https://clinic.example/book",
  "notify": true,
  "scheduledAt": "2026-10-01T10:00:00.000Z"
}
```

Returns `202`:

```json
{ "notificationId": "uuid", "status": "QUEUED" }
```

This sends one Google class-level message. The API enforces at most 3 broadcasts per clinic per rolling 24 hours.

## Segment

`POST /api/v1/clinics/:clinicId/notifications/segment`

```json
{
  "segment": { "tier": "Gold", "inactiveDays": 60 },
  "header": "We miss you",
  "body": "Your Gold benefits are waiting.",
  "notify": true
}
```

Returns `202` with a `notificationId`. Members without a synced Google pass are marked `SKIPPED`. Marketing pushes that would consume the reserved transactional quota are downgraded to `TEXT` and marked `DOWNGRADED`.

## Single Member

`POST /api/v1/members/:memberId/notifications`

```json
{
  "header": "Reward unlocked",
  "body": "Ask reception about your reward.",
  "notify": true
}
```

Returns `202` with a `notificationId`.

## History And Status

`GET /api/v1/clinics/:clinicId/notifications?status=SENT&type=SEGMENT&cursor=uuid`

Returns paginated notifications: `{ "items": [...], "nextCursor": "uuid-or-null" }`.

`GET /api/v1/notifications/:id`

Returns `{ "notification": {...}, "counts": { "total": 10, "sent": 7, "downgraded": 1, "failed": 0, "skipped": 2 } }`.

`DELETE /api/v1/notifications/:id`

Marks the notification cancelled and best-effort removes Google messages from the class or objects.

## Quota

`GET /api/v1/members/:memberId/notification-quota`

Returns:

```json
{ "used": 2, "remaining": 1, "resetsAt": "2026-09-30T09:00:00.000Z" }
```

Google allows 3 notification-triggering sends per object per rolling 24 hours. Marketing sends may use at most 2 so one slot remains for points/tier updates.

## Settings

`GET /api/v1/clinics/:clinicId/notification-settings`

`PUT /api/v1/clinics/:clinicId/notification-settings`

```json
{ "notifyOnCredit": "MILESTONE_AND_TIER", "marketingEnabled": true }
```

`notifyOnCredit` is `NEVER`, `MILESTONE_AND_TIER`, or `ALWAYS`.

`PATCH /api/v1/clinics/:clinicId/notification-settings` is the partial update current clients use. Per-automation switch, copy and timing live under `automations`; send only what changed:

```json
{ "automations": { "BONO_INACTIVE": { "enabled": true, "timing": { "inactiveDays": 14 } } } }
```

The thresholds each event accepts, with their ranges and defaults, come from the `timing` fields in `GET /api/v1/notification-automations/catalog`:

| Event            | Key                                                | Default | Range |
| ---------------- | -------------------------------------------------- | ------- | ----- |
| `BONO_INACTIVE`  | `inactiveDays`: days without using the bono        | 30      | 7–365 |
| `REVIEW_REQUEST` | `minVisits`: ask from this visit on                | 2       | 1–20  |
| `REFERRAL_PROMO` | `activeDays`: activity window for "active" members | 90      | 7–365 |

A key the event does not have, or a value out of range, is refused. GET always returns every key the event has (the stored value, or the default).

## Review Rating Page

An opt-in mode of `REVIEW_REQUEST`. It is off for every clinic until it is switched on. While it is off, the request is the original one: sent once per member, from `minVisits`, linking straight to `googleReviewUrl`.

```json
{
  "ratingPageEnabled": true,
  "ratingEveryVisits": 3,
  "automations": { "REVIEW_REQUEST": { "body": "… {feedback_link}" } }
}
```

**When it is sent.** With the page on, the request goes out after every `ratingEveryVisits` visits (1–20, default 3), counting the member's non-voided visits. It stops for good once the member rates.

Either way (page on or off), the after-visit request is a delayed job that runs **one hour** after the visit is recorded (`REVIEW_REQUEST_DELAY_MS`), and decides then whether the member is due. Sent at once it reached the phone together with the visit's points message, and an iPhone shows only one of two Apple Wallet updates arriving at the same moment. The daily catch-up leaves visits younger than that hour to the delayed job.

**The link.** `{feedback_link}` is the member's own link to `<FRONTEND_URL>/opina/<token>`.

**Where the stars lead.** The page never moves on by itself. 5 stars get a message asking for a Google review and a prominent button to `googleReviewUrl`; pressing it is recorded (`googleClickedAt`), which is how the clinic counts 5-star Google reviews. 1–4 stars get a free-text box: the comment is stored on the `ReviewFeedback` row and shown on the clinic's Opiniones page. They also keep a small link to Google, because Google's policy forbids asking only satisfied clients. `googleFormUrl` is no longer used (it was where 1–3 stars went before comments).

**What a save must satisfy.** A save that touches the page or the review copy is refused unless:

- with the page on, the body contains `{feedback_link}`, and the longest likely Apple card line still shows the whole link;
- with the page off, the copy does not contain `{feedback_link}`.

`GET /api/v1/notification-automations/catalog` carries the page's copy and its `everyVisits` range under `REVIEW_REQUEST.ratingPage`.

**Public endpoints** (no login; the token is the key):

| Endpoint                                            | Notes                                                                                                                                                 |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/review-feedback/:token`                | Returns the clinic's name, logo and colour, plus the outcome once rated.                                                                              |
| `POST /api/v1/review-feedback/:token/rating`        | Body `{ "rating": 1-5 }`. Saves the stars and answers `{ rating, destination: "GOOGLE" \| "NONE", url, googleUrl, asksComment, comment }`.            |
| `POST /api/v1/review-feedback/:token/comment`       | Body `{ "comment": "…" }` (up to 2000 characters). Only for a link rated 1–4 stars; blank clears it. Answers like `/rating`.                          |
| `POST /api/v1/review-feedback/:token/click/:target` | `target` is `google` (or `form`, for pages from before comments); takes no body. Records, the first time only, that the page sent the customer there. |

**Staff list (Opiniones).** `GET /api/v1/clinics/:clinicId/review-feedback?cursor=uuid` returns the rated links, newest first, as `{ "items": [...], "nextCursor": "uuid-or-null" }`. Each item has the member's name, the visit date, the stars, the rating date, `googleClicked`, `formClicked` and `comment`.

`GET /api/v1/clinics/:clinicId/review-feedback/status` returns `{ "ratingPageEnabled": boolean, "everEnabled": boolean }`, for the dashboard menu: Opiniones shows once the page was ever switched on. It only reads, so a clinic without a settings row does not get one.

## Geo Locations

`GET /api/v1/clinics/:clinicId/geo-locations`

`PUT /api/v1/clinics/:clinicId/geo-locations`

```json
{
  "locations": [{ "name": "Main clinic", "latitude": 40.4168, "longitude": -3.7038 }]
}
```

Returns the stored locations plus:

```json
{ "note": "Nearby alerts are shown by Google Wallet; text and timing are not configurable." }
```

Google Wallet accepts up to 10 MerchantLocations per class.
