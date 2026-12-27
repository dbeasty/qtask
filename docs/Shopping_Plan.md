# QTask Shopping — Design & Implementation Plan

Status: **Phases 0–7 implemented** (6a agent & MCP tools incl. `where_is`, 6b vision; see §7); Phase 8 is still to come. Written 2026-12-09 against `feat/kdb-0.9.9` (after v0.1.62).

Rev 2 (same day): added **photos / camera** for all tasks (§3.5, §5.5, §5.7) and **stores & in-store location** (§3.6, §5.6); phases renumbered.

## 1. Goal

Make buying things a first-class part of getting tasks done, in two flavours that share one model:

| | Grocery shopping | Project shopping (e.g. "Fix the roof") |
|---|---|---|
| Shape | A long-lived list, refilled every week | A bill of materials attached to the work |
| Who | Household, several people adding and checking | Usually one person, maybe a contractor |
| Where | Phone, in the store, often poor signal | Planned on desktop, bought at the hardware store |
| Money | Running trip total, rough budget | Estimate vs actual, rolls into project cost |
| Done means | This trip is finished; the list lives on | Everything bought (or on hand) before the work starts |

The user's framing is the right one: **a grocery list starts as an ordinary task** and grows into "shopping mode" as you use more of it. No separate app or silo.

## 2. What already exists (and why we build on it)

qtask already has most of the skeleton:

- **`MaterialLine`** on every task *and* subtask: `{ _id, description, quantity, unitPrice }` (`src/types/task.ts`, `src/models/index.ts`), edited by `client/src/components/TaskMaterialsEditor.tsx`.
- **Cost rollup**: `src/utils/taskCostRollup.ts` sums `materialsTotal` up the subtask tree and into projects; shown in `ExpenseTree` on the Projects page; recomputed after sync by `src/sync/derived.ts`.
- **Steps** (checklist) with `done` flags and progress.
- **Agent / MCP**: `create_task` and `update_task` already accept `materials` (`src/agent/tools.ts`).
- **Projects with roles** (`owner/manager/editor/executor/viewer`) — a "Household" project shared with family is just a project.
- **Mobile client** (Expo) with `TaskDetailScreen`, and the **offline sync engine** (`src/sync`).
- **Object storage** with three backends — local disk, S3, KDB attachments (`src/services/storage/`) — already used for feedback screenshots, with image type sniffing (`detectContentType` in `src/services/feedbackService.ts`) and multer upload handling (`src/routes/feedback.ts`).
- **A vision model** on the local Ollama box (`config.ollama.visionModel`, used by `src/services/feedbackVisionService.ts`), so reading a receipt or a shelf tag can run on-prem.

Gaps that matter here: **tasks have no attachments yet** (the PRD lists them, nothing implements them), the **mobile app has no camera/image library** (`mobile/package.json` has no `expo-image-picker`/`expo-camera`), and **sync replicates documents, not file bytes**.

**Decision: a shopping item *is* a `MaterialLine`, extended.** The roof's shingles and the week's milk are the same kind of thing — something with a quantity, maybe a price, that has to be bought. That keeps one editor, one cost rollup, one set of agent tools, and makes "shopping mode" a *view* over any task that has materials rather than a new entity.

## 3. Data model

### 3.1 `MaterialLine` (all new fields optional → existing data stays valid)

```ts
type ItemStatus = 'needed' | 'purchased' | 'on_hand' | 'skipped';

interface MaterialLine {
  _id: string;
  description: string;        // "Architectural shingles", "Milk"
  quantity: number;           // now decimal (1.5 kg); today the editor parses int
  unit?: string;              // 'pcs' | 'kg' | 'l' | 'bundle' | 'box' | 'sq ft' | free text
  unitPrice: number;          // ESTIMATE (existing field, meaning unchanged)
  actualUnitPrice?: number;   // what it really cost, entered at the shelf / from receipt
  category?: string;          // aisle / trade grouping: Produce, Dairy, Roofing, Fasteners
  store?: string;             // preferred store by name; Phase 4 adds Store records (§3.6) matched by name
  status?: ItemStatus;        // missing = 'needed'
  purchasedAt?: Date;
  purchasedBy?: string;       // userId
  note?: string;              // "the 30-year ones", "lactose free"
  url?: string;               // product link
}
```

- `on_hand` matters for projects ("we already have the ladder") — it counts as satisfied but costs nothing new.
- `skipped` = "store was out / decided not to" — satisfied for this trip, kept for history.

### 3.2 Task

```ts
kind?: 'standard' | 'shopping';   // missing = 'standard'
```

- `kind: 'shopping'` makes the task **open in shopping mode by default** and switches its progress to *items satisfied / items total* (like steps do today). It's a presentation/progress switch, not a different collection.
- Any `standard` task with materials (the roof) still gets a **"Shop" button** — shopping mode is available everywhere; `kind` only changes the default.

### 3.3 Cost rollup

Extend `CostRollupTotals` with:

- `materialsEstimate` — Σ qty × `unitPrice` for all lines except `on_hand`/`skipped`
- `materialsSpent` — Σ qty × (`actualUnitPrice ?? unitPrice`) for `purchased` lines
- `materialsRemaining` — estimate of lines still `needed`

`materialsTotal` keeps its current meaning (= spent + remaining) so existing UI/ExpenseTree keeps working. Remember the `sameTotals` field list in `src/sync/derived.ts` must include the new fields.

### 3.4 Trip history (grocery)

A grocery list is **one long-lived task**, not a task per trip. "Finish trip" does:

1. Writes an `activities` entry `action: 'shopping_trip'` with the purchased lines, store, total, who.
2. Removes `purchased`/`skipped` lines from the list (they now live in history); `needed` lines stay for next time.

History in `activities` is what powers suggestions later (§7, Phase 7) and needs no new collection — and `activities` is already replicated by sync. The trip entry also records the **order items were checked off**, which §3.6 uses to learn walking order.

### 3.5 Photos (all tasks, not just shopping)

A new **`attachments` collection**, one document per photo — not an array on the task. Arrays are merged as one value (§4), so two people adding photos at once would lose one; separate documents can't collide.

```ts
type PhotoRole =
  | 'reference'   // what we're getting: the exact shingle colour, the yogurt brand, the broken part to match
  | 'purchased'   // what we got
  | 'receipt'
  | 'location'    // the shelf / aisle sign
  | 'progress'    // before / during / after (the roof job itself)
  | 'general';

interface Attachment {
  _id: string;
  taskId: string;
  subtaskPath?: string[];     // photo on a subtask
  materialLineId?: string;    // photo on a shopping item
  storeLocationId?: string;   // photo of where it is in the store (§3.6)
  role: PhotoRole;
  storageKey: string;         // full image in ObjectStorage
  thumbKey: string;           // ~320px thumbnail
  contentType: 'image/jpeg' | 'image/png' | 'image/webp';
  width: number; height: number; bytes: number;
  sha256: string;             // dedupe, and blob sync later (§4)
  caption?: string;
  takenAt?: Date;
  createdBy: string;
  createdAt: Date;
}
```

- **Privacy:** strip EXIF (especially GPS) before storing. Camera photos carry the home address of whoever took them, and these get shared with a household or a contractor.
- **Size:** resize on the device to ~1600 px long edge, JPEG ~80 %, and make the thumbnail there too. That keeps uploads small on mobile data and means the server needs no native image library. iPhone HEIC is converted on the device (`expo-image-manipulator`).
- **Access:** served only through an authenticated route that checks the task's project role (viewer can see, editor can add/delete, executor can add `purchased`/`receipt`/`location` photos while shopping). Never public URLs.
- **Lifecycle:** deleting a task, subtask or line deletes its attachments and their stored bytes. "Finish trip" keeps `purchased`/`receipt` photos attached to the trip's history entry.
- Add `attachments` to the replicated collections in `src/sync/policy.ts` (scope = the task's project).

### 3.6 Stores and where things are

Two small collections, scoped to a project so a household or a crew shares them:

```ts
interface Store {
  _id: string;
  projectId: string;          // e.g. "Household"
  name: string;               // "Home Depot — Main St"
  address?: string;
  geo?: { lat: number; lng: number };   // optional, user-entered or set "I'm here now"
  categoryOrder?: string[];   // walking order of categories/aisles, learned or hand-sorted
  notes?: string;             // "contractor desk at the back, lumber yard outside"
}

interface StoreLocation {      // "where is X in store Y" — remembered, not per trip
  _id: string;
  storeId: string;
  itemKey: string;            // normalised description: "roofing nails 1-1/4"
  aisle?: string;             // "24"
  section?: string;           // "Roofing", "Dairy"
  bay?: string;               // "B4", shelf "top"
  note?: string;              // "behind the tarps"
  updatedBy: string;
  updatedAt: Date;
}
```

- Location is remembered **per store per item**, not on the line: milk is in aisle 3 at one store and aisle 12 at another, and you want it remembered next week.
- A `location`-role photo can hang off a `StoreLocation` — often faster than typing "aisle 24, bay B4".
- **Walking order:** each trip records the order items were checked off; after a few trips the store's `categoryOrder` is suggested from that, so the list sorts in the order you actually walk.

## 4. Concurrency (the one non-obvious risk)

Two people in the same store checking items off the shared grocery list is the headline use case, and today it would **lose check-offs**:

- **Online:** the web client sends the *whole* `materials` array on save (`materialsForApi`), so last writer wins.
- **Offline / device sync:** `src/sync` merged at **top-level field** granularity and treated arrays as atomic — concurrent edits to `materials` → one side wins, the other becomes a `sync_conflict` activity. Fixed for task-level lists by Phase 8a (below).

Plan:

- **Phase 0 — item-level endpoints.** `PATCH /api/tasks/:id/materials/:lineId` and `POST .../materials` (add), `DELETE .../materials/:lineId`. Implemented as load–modify–save under the existing per-task save lock (`withTaskSaveLock`) plus version-retry save, which covers task and subtask lines alike. Shopping mode only ever uses these, never whole-array saves. This fixes the online case.
- **Photo bytes and sync.** The sync engine replicates the `attachments` documents; the image bytes move separately, by content hash (Phase 8b, **done**, `src/sync/blobs.ts`). Online clients upload straight to object storage. A device in local mode stores the stripped image under the document's own key; after each sync round it fetches the bytes it lacks and pushes the ones its peer lacks, by `sha256` (thumbnails by `thumbSha256`). A peer that has the document but not yet the bytes answers its byte routes with 404 ("Photo bytes not found") until they arrive.
- **Phase 8a — element-level merge in sync** for keyed arrays (task `materials` and `steps`): **done** (`src/sync/keyed.ts`, model in `src/sync/README.md`). Per-element, per-sub-field stamps keyed by `_id` in the sync record, removals as element tombstones (delete wins), a deterministic order (an LWW order register, then concurrent additions by when they were added). Two people checking off different items offline both keep their check-offs; the same item's same field is won by the later edit and the loser is a `sync_conflict` activity (`field: "materials.<lineId>.status"`). Peers from before 8a still sync (they see the array as one value; a concurrent write from one falls back to whole-list last-writer-wins, logged). **Still atomic:** lists nested in a subtask (`subtasks[].materials` / `.steps`) — concurrent offline edits there conflict as a whole, as before. Executors' offline check-offs are still refused by the hub (`materials` is not an executor field there); online they use the item endpoints.

## 5. UX

### 5.1 Starting simple (grocery as a basic task)

- **"New shopping list"** quick action (web + mobile) → creates a task `kind: 'shopping'`, title "Groceries", in the active project (e.g. "Household").
- Adding items is a single text box with a forgiving parser: `2 kg apples`, `milk x2`, `eggs` → qty / unit / description. Paste a multi-line list → many items.
- At this level it looks and behaves like a checklist. Quantity, unit, price, store and category are all optional and hidden until used.
- **Promote:** any existing task with steps gets "Convert steps to shopping items", so someone who already made a "Groceries" task with steps doesn't start over.

### 5.2 Shopping mode (the in-store view)

Opened from a shopping task, from any task's materials ("Shop"), or from the aggregated lists below.

- Big tap targets; tap = purchased (moves to a collapsed "In cart" section), swipe/long-press for on hand / skipped / edit.
- Grouped by **category** (aisle order) or **store**; filter "only Home Depot".
- Optional price entry on check-off → running **trip total vs estimate**.
- Quick-add bar stays at the top (you always remember something in the store).
- Shows who added an item and who bought it (shared lists).
- **Finish trip** button (grocery) → §3.4.
- Mobile is the primary target here; it must work with flaky signal (React Query persisted mutation queue, then item-level endpoints).

### 5.3 Project shopping (the roof)

- Materials stay on the tasks where they're used: shingles on "Replace shingles", flashing on "Redo chimney flashing", nails on both.
- **Project → "Shopping" tab**: aggregates every line across the project subtree (derived, not stored).
  - Merges duplicates by normalized description + unit for display ("Roofing nails — 3 boxes, from 2 tasks"); checking a merged row updates each source line.
  - **Needed by** = the earliest due date of the tasks using it; sort by that so you buy what blocks the next job first.
  - Each line links back to its task.
- **Budget:** `ExpenseTree` shows estimate vs spent vs remaining from §3.3.
- **Readiness:** a task whose materials aren't all satisfied shows a small "materials pending" indicator; optionally a soft block (a task can't be marked *in progress* without a warning).

### 5.4 Global "Shopping" page

"I'm at Costco — what do I need from anywhere?" One page listing every `needed` line across all tasks and projects the user can access, grouped by store, then category. This is where grocery and project shopping meet: the Costco run picks up both milk and the tarp for the roof.

### 5.5 Camera and photos

Photos work on **every task**, not only shopping. "Fix the roof" gets before/after progress shots the same way an item gets a reference photo.

- **Capture:** on mobile, `expo-image-picker` (camera or library). On the web, `<input type="file" accept="image/*" capture="environment">`, which opens the camera on phones, plus drag-and-drop and paste on desktop.
- **"What we're getting":** a reference photo on an item shows as a thumbnail in shopping mode. Tap it and it fills the screen so you can hold it up next to the shelf. This is the killer use for projects: photograph the old flashing or the cracked fitting at home, match it in the store.
- **"What we got":** when you check off an item, a quick **camera button** takes a `purchased` photo. Useful for the person at home ("is this the right one?") and as a record for project work.
- **Receipt:** on "Finish trip" or on a project's shopping tab, snap the receipt and attach it to the trip / project.
- **Gallery:** a task's photos appear in a strip on the task detail page, filterable by role. The project view shows all photos in the subtree (before/after of the whole roof).
- **Shared lists:** "Alex added a photo to *Greek yogurt*" uses the existing notifications.

### 5.6 Where it is in the store

- When a store is selected (or detected, below), each item shows its remembered spot: **"Aisle 24 · Roofing · bay B4"** and, if there is one, a tap-to-see shelf photo.
- Recording a spot is one tap during check-off: "Where was it?" → aisle / section / photo. Everything is optional and skippable; nobody wants a form in a store.
- The list **sorts in walking order** for that store (learned from trips, or drag categories into order once).
- **Which store am I in?** Opt-in: when shopping mode opens, the phone's location is compared **on the device** against saved stores' `geo` and the matching store is preselected. Position is not sent to the server or stored. "I'm here now" saves the current position on a store once.
- Items with no remembered spot at this store float into a "Find" group at the end, so the walk stays clean.

### 5.7 Camera + vision (on the local Ollama vision model)

All of these produce a **staged proposal** you confirm. They never edit the list on their own, and they degrade gracefully if the vision model is off or wrong.

- **Photo → items:** photograph a handwritten list, the fridge whiteboard, or a page of a roofing guide → proposed items with quantities.
- **Receipt → prices:** match receipt lines to the trip's purchased items and fill `actualUnitPrice`. That feeds the project's estimate-vs-actual budget with no typing.
- **Shelf tag → price and location:** a photo of a big-box shelf label often shows price and aisle/bay; propose both.
- Reuses the request/parse/error pattern of `feedbackVisionService.ts`, and `llmMetrics` for cost/latency tracking.
- Optional later: **barcode scan** (`expo-camera`) to recognise "the same thing as last time", remembered per user. No external product database by default.

## 6. Agent / MCP

Extend rather than invent:

- `materialLineSchema` in `src/agent/tools.ts` gains `unit`, `category`, `store`, `status`, `note`.
- New tools (also exposed through `src/mcp/toolGroups.ts`):
  - `add_shopping_items({ taskId? , list?: 'groceries', items: string | Item[] })` — "add milk and eggs to groceries". With no `taskId`, resolves the user's **default shopping list** (most recently used open `kind: 'shopping'` task; user can pin one).
  - `update_shopping_item({ taskId, lineId, status, actualUnitPrice? })`
  - `get_shopping_list({ scope: 'task' | 'project' | 'all', id?, store?, status? })` — includes the remembered in-store location when `store` is given
  - `where_is({ item, store? })` — "where are the roofing nails at Home Depot?"
  - `attach_photo` is **not** an agent tool: photos come from the user's camera, and the agent sees them only through the vision proposals in §5.7.
  - `plan_materials({ taskId })` — "what do I need to fix the roof?" → proposes a material list with rough quantities/estimates as a **staged proposal** (reuse `stagingService` / `stageCreateProposal`), never written without confirmation; estimates clearly labelled as estimates.
- **Auto-categorisation:** deterministic keyword dictionary on the server first (cheap, works offline, works with small local models); agent can override.
- Update `src/agent/context.md` / `context-mcp.md` so the model knows lists exist and prefers `add_shopping_items` over `update_task` with a full materials array (which would reintroduce §4's lost-update problem).

## 7. Phased plan

Each phase ships on its own and leaves the app consistent. **Phase 3 (photos) depends only on Phase 0's attachment plumbing being agreed, not on shopping**, so it can run in parallel with Phases 1–2. It also closes the PRD's "attachments" gap for every task.

### Phase 0 — Model & API foundation
- Extend `MaterialLine` (+ input types) in `src/types/task.ts`, Mongoose schema in `src/models/index.ts`, `shared/src/types.ts`, `client/src/types.ts`; `kind` on task.
- `store` is a free-text name for now; Phase 4 adds `Store` records and matches them by name (no migration of lines needed).
- Decimal quantity (editor `parseQuantity` → float; schema min 0 stays).
- Whole-list saves keep each existing line's shopping fields when the input omits them (`null` clears), so today's web editor, the mobile app and the agent cannot wipe them.
- Item-level REST endpoints (§4) — `POST /api/tasks/:id/materials`, `PATCH|DELETE /api/tasks/:id/materials/:lineId`, `?path=` for subtask lines — serialized by the existing per-task save lock, with role checks: **status changes need `executor`**, add/edit/delete need `editor` (matches `loadAccessibleTaskWithRole` usage in `taskService`).
  - **Who is getting it** (`assigneeId` on a line, added after Phase 3): intent set up front, unlike `addedBy`/`purchasedBy`. Claiming an unclaimed line for yourself, or letting go of your own claim, is working the list and needs `executor`; assigning anyone else, or taking or clearing someone else's claim, needs `editor` (`assigneeChangeNeedsEditor` in `src/utils/materialLine.ts`). The assignee must be able to see the task (its owner or a member of one of its projects), checked on the per-item endpoints only. Merged rows (§5.3, §5.4) carry `assigneeIds` (distinct assignees of the still-needed sources) and `partlyUnassigned`, and the responses carry `people` (id → display name). Shopping mode can group by who and filter to "just mine". Tests: `tests/shopping-assignee.test.ts`.
- Cost rollup split (§3.3) incl. `src/sync/derived.ts` field list.
- Tests: rollup with mixed statuses, positional update on all three stores (memory/Mongo/KDB), subtask-line update with concurrent writer, backward compat of old docs.

### Phase 1 — Basic shopping list (web)
Status: **implemented.** "🛒 New shopping list" on the Tasks page; `ShoppingMode` (shopping tasks open in it, "Shop" button on any task and in the materials section) works only through the per-item endpoints, with optimistic check-off, "In cart" section, on hand / skip / edit / remove menu (long-press, right-click or ⋯), grouping by category / store / list order, store filter, optional price on check-off, trip total vs estimate, quick add (paste = many items), who added and bought (lines gain `addedBy`). `POST /api/tasks/:id/shopping/finish-trip` (executor+) logs `shopping_trip` with lines, total, estimate, store, buyers and `checkOffOrder`, then removes purchased and skipped lines (needed and on-hand stay). `POST /api/tasks/:id/shopping/convert-steps` (editor+; done steps become purchased). Tests: `tests/shopping-lists.test.ts`, `tests/shopping-client-helpers.test.ts`.
- "New shopping list" action; `kind: 'shopping'` progress = satisfied/total.
- Quick-add parser: done in Phase 0 as `shared/src/shopping.ts` (`parseShoppingItem`, `parseShoppingList`, `shoppingTotals`).
- Shopping mode component (`client/src/components/ShoppingMode.tsx`), "Shop" button on materials section, "Finish trip" + `shopping_trip` activity (including check-off order).
- "Convert steps to shopping items".

### Phase 2 — Mobile shopping mode
- Shopping mode in `mobile/` (`TaskDetailScreen` entry + dedicated screen), quick add, swipe actions.
- Persisted React Query mutation queue for offline check-offs, replayed against item-level endpoints.

### Phase 3 — Photos for every task

**Status: implemented** (branch `claude/shopping-photos-9ad33b`). What landed:
- Server: `attachments` collection (`src/models/index.ts`, all backends, replicated with its task's scope; the sync hub applies the same role rules as the routes, `src/types/attachment.ts`). Routes in `src/routes/attachments.ts`: `GET|POST /api/tasks/:id/attachments` (multipart `photo` + optional `thumb`, `role`, `path`, `materialLineId`, `caption`, `takenAt`; list filters `role`, `materialLineId`, `path`), `GET|PATCH|DELETE /api/attachments/:id`, `GET /api/attachments/:id/file|thumb`. Sniffed PNG/JPEG/WebP only (415 otherwise), `PHOTO_MAX_BYTES` (10 MB) / `PHOTO_MAX_THUMB_BYTES` (1 MB), metadata stripped without a native library (`src/utils/images.ts`: JPEG APP1/APP13/COM…, PNG text/eXIf, WebP EXIF/XMP). Cascade (`src/services/attachmentCascade.ts`): task, subtask, line and project deletes remove documents and bytes; move/promote/attach/keep-children carry photos along.
- Web: `client/src/components/photos/` — `TaskPhotosProvider` + `PhotoStrip` on task detail (role filter, camera/file/drag/paste upload, canvas resize 1600 px JPEG 80 % + 320 px thumb), `PhotoViewer` (full screen), `LinePhotoThumb` in the materials editor, `PhotoCaptureButton` for shopping mode's camera-on-check-off.
- Mobile: `mobile/src/photos/` — `expo-image-picker` + `expo-image-manipulator` (resize, HEIC→JPEG, thumbnail), persisted upload outbox (`expo-file-system`, document directory) retried on reconnect / app foreground, `PhotoStrip` on `TaskDetailScreen`, reusable `PhotoCaptureButton`.
- Shopping mode (web `ShoppingMode`, mobile `ShoppingModeScreen`): item thumbnails (web), "Photo of it" in the item menu (`purchased` once in the cart; editors may add a `reference` before), "Receipt photo" next to Finish trip. Finish trip keeps the photos of the lines it moves to history: they stay on the task, unlinked from the line, captioned with its description. Mobile waits for queued item photos before finishing a trip.
- Not yet: sync changes to a task's tree that arrive from a device do not run the cascade (only the REST paths do); notifications for added photos (§5.5).
- `attachments` collection + data-layer support on all three stores; add to `src/sync/policy.ts`.
- Upload route (multer, reuse `detectContentType`, size limit, EXIF stripping), authenticated download/thumbnail routes with project-role checks, cascade delete with task/subtask/line.
- Web: photo strip on task detail, role filter, capture/drag/paste upload, full-screen viewer; thumbnails in shopping mode.
- Mobile: add `expo-image-picker` + `expo-image-manipulator` (resize, HEIC→JPEG, thumbnail on device), upload outbox that survives no signal and app restarts.
- In shopping mode: reference photo on items, camera button on check-off (`purchased`), receipt on "Finish trip".
- Tests: role checks, EXIF really removed, cascade delete removes bytes in local/S3/KDB storage, outbox retry.

### Phase 4 — Stores & in-store location
- `Store` (full: address, geo, `categoryOrder`, notes) and `StoreLocation` collections, CRUD routes, store picker.
- "Where was it?" one-tap capture on check-off; location + shelf photo shown per item for the selected store; "Find" group.
- Walking-order learning from trip check-off order; manual drag ordering.
- Opt-in on-device "which store am I in" matching (`expo-location`, foreground only).

**Status: implemented** (branch `claude/musing-swanson-dab028`). What landed:
- Collections `stores` (project-scoped, or the owner's when the list has no project; `nameKey` unique per project, `geo`, `categoryOrder` + `categoryOrderManual`, last 10 `recentTrips`, `tripCount`, `notes`) and `storeLocations` (`storeId` + `itemKey`, `aisle`, `section`, `bay`, `note`, `photoId` → a `location` attachment). Registered on Mongo, KDB and memory; replicated in `src/sync/policy.ts` (scope `p:projectId`, else `u:owner`); hub write checks in `src/sync/hub.ts`. Deleting a project deletes its stores and their locations.
- Material lines keep the free-text `store`; a Store is matched by name, case-insensitively, within the list's projects and created on first use (`POST /api/tasks/:id/shopping/stores`).
- Routes: `GET|POST /api/projects/:id/stores`; `GET /api/stores`; `GET|PATCH|DELETE /api/stores/:id`; `PUT|DELETE /api/stores/:id/here` ("I'm here now"); `GET /api/stores/:id/locations`, `GET …/locations/lookup?item=`, `PUT|DELETE …/locations`; `GET /api/tasks/:id/shopping/context` (stores, rights, suggestions, usual items). Viewer reads; executor names a store, sets its position and records spots; editor renames, deletes and sorts.
- Walking order is learned at **Finish trip** from the trip's check-off order (average relative position of each category over the last 10 trips) unless set by hand; `categoryOrder: null` goes back to learning. Pure logic in `src/utils/walkingOrder.ts`.
- Web shopping mode: store picker with saved stores and "+ New store…", per-item 📍 spot, "Where was it?" after check-off (aisle / section / bay + shelf photo), a "Find" group for items with no spot (only once the store has some spots), walking-order editor (drag or ↑/↓, "Use learned order"), "I'm here now".
- Mobile shopping mode: the same picker, spots, "Find" group and "Where was it?" modal; "Pick store by location" (off by default) asks for foreground location and matches saved store positions **on the phone** (`nearestStore`, 250 m widened by the fix's accuracy); the position is sent only on "I'm here now". No walking-order editor on mobile (learned order only).
- Shared helpers in `shared/src/stores.ts` (`groupForStore`, `formatLocation`, `nearestStore`, …).
- Tests: `tests/shopping-stores.test.ts`, `tests/shopping-learning.test.ts`, `tests/sync-hub-authz.test.ts` (Mongo and KDB), `shared/src/stores.test.ts`, `mobile/src/shopping/storeView.test.ts`.
- Not done: the mobile "Where was it?" has no shelf photo link (mobile photos upload through an offline outbox, so there is no attachment id to save yet); spots are saved online only (no outbox); the project / global Shopping views do not use walking order yet.

### Phase 5 — Project shopping
Status: **implemented, except photos and store locations / walking order** (those need Phases 3 and 4). `GET /api/projects/:id/shopping` (accessible subtree, merged by description + unit, needed-by = earliest due date of the tasks still needing it, sources with task / subtask path / line id and the viewer's check/edit rights); project **🛒 Shopping** tab, where ticking a merged row patches each source line; estimate / spent / to-buy in `ExpenseTree` and the project tracking summary (`materialsEstimate` is computed per tree, not stored); 🛒 *n* "materials pending" badge on task and subtask rows (warn only, per open question 2). Global **Shopping** view + `GET /api/shopping?store=…`: needed lines everywhere, by store then category; a store filter keeps lines with no store.
- Aggregation service `GET /api/projects/:id/shopping` (subtree, merge, needed-by) and the project **Shopping** tab, with photos and store locations.
- Estimate / spent / remaining in `ExpenseTree`; "materials pending" indicator on tasks; project photo gallery (before/after).
- Global **Shopping** page `GET /api/shopping?store=…`, sorted by that store's walking order.

### Phase 6 — Agent, MCP & vision
- Schema extension + the tools in §6 (incl. `where_is`), default-list resolution, staged `plan_materials`, keyword categoriser, context docs, MCP tool group, agent tests (incl. small-model text tool-call parsing in `parseTextToolCall.ts`).
- Vision proposals (§5.7): photo → items, receipt → actual prices, shelf tag → price + location; all staged; `llmMetrics` call types.

**Status — 6a done (non-vision):**
- `materialLineSchema` (and the advertised JSON schemas of `create_task` / `update_task`) carry `unit`, `category`, `store`, `status`, `note`; `create_task` takes `kind`, and a new `kind: 'shopping'` task's lines are categorised.
- Tools in `src/agent/shoppingTools.ts`, registered with the in-app agent and MCP: `add_shopping_items`, `update_shopping_item`, `plan_materials` (writes: approval proposals in the agent, `MCP_WRITE_TOOLS` staged proposals over MCP) and `get_shopping_list` (`MCP_READ_TOOLS`). All writes go through `taskService.addMaterial` / `updateMaterial`, so role rules (executor may only check off and price) apply unchanged.
- Default list: `taskService.findDefaultShoppingList` = most recently updated open `kind: 'shopping'` task the user can edit (per-item changes now stamp `updatedAt`, which `replaceOne` saves otherwise leave alone). None → "Groceries" is created in the conversation's / MCP session's active project (pinned on the proposal for MCP), else the user's default project. Pinning a list is not built yet.
- `plan_materials({ taskId, subtaskPath?, items })`: the calling model supplies the items; the server never calls an LLM itself. Each line's note starts "AI estimate — check quantity and price" and the result reports `estimateTotal`.
- Keyword categoriser `src/utils/shoppingCategory.ts` (longest keyword wins, explicit category overrides); server port of the quick-add parser `src/utils/shoppingParse.ts` (plus "milk and eggs" splitting for model text). The categoriser is applied by the agent tools only, not yet by the REST `POST /materials` route.
- Argument repair for small models (aliases such as `id`/`itemId` → `lineId`, `"bought"` → `purchased`, numbers as strings, items as a JSON string) in `normalizeShoppingToolArgs`; text tool calls are picked up by `parseTextToolCall.ts` through the derived tool-name list.
- Tests: `tests/shopping-agent-utils.test.ts`, `tests/shopping-agent-tools.test.ts`, `tests/mcp-shopping.test.ts` (Mongo and KDB).

**Status — 6b done (vision, §5.7):**
- `src/services/photoVisionService.ts` reads an existing photo the caller can see with `config.ollama.visionModel` (same request / parse / error pattern as `feedbackVisionService.ts`; `llmMetrics` call types `photo_items`, `photo_receipt`, `photo_shelf_tag`, source `photo_vision`). Modes: `items` (handwritten list, whiteboard, guide page → description / quantity / unit, auto-categorised), `receipt` (→ `actualUnitPrice` for the list's **purchased** lines, unit price = line total ÷ quantity when not printed, plus unmatched receipt lines; totals / tax / payments dropped) and `shelf_tag` (→ price, per-unit text and aisle / bay as a plain `location` string — not stored; Phase 4 can wire it to store locations — for the photo's own line, else the closest open line by name).
- Parsing and matching are pure (`src/utils/photoVisionParse.ts`): strict JSON shape (one object with the expected array; anything else is 502 "unreadable answer"), forgiving values ("$3.49", "3,49", quantities as strings), caps on proposal size. Receipt matching normalises text (receipt shorthand like `GRK` → greek, sizes and plurals dropped) and scores by word overlap with prefix matches and character bigrams; pairs are assigned best-first, each line used once, below 0.5 = unmatched.
- Routes: `POST /api/attachments/:id/read { mode, taskId? }` → `{ proposal }` (writes nothing); `POST /api/attachments/:id/read/apply-items { taskId?, subtaskPath?, items }` (editor) and `…/read/apply-prices { taskId?, prices }` (executor or better) write what the user kept through `taskService.addMaterial` / `updateMaterial`. Reading needs the role its result would need (items = editor, prices = executor), so viewers never spend model time. 503 when the model is unreachable or times out (`PHOTO_VISION_TIMEOUT_MS`, default 90 s) or `PHOTO_VISION_ENABLED=false`; `/health` reports `features.photoVision`.
- Web: the photo viewer offers role-appropriate reads (receipt → prices; reference / general → items or shelf tag; location / purchased → shelf tag); a review sheet lets the user edit / un-tick before applying. Shopping mode's finish form offers "Read prices from receipt" right after the receipt photo, while the bought lines are still on the list (Finish trip removes them). Mobile: the same read actions in the photo viewer (page-sheet review) and "Read prices from receipt" in shopping mode once the receipt has uploaded. Draft / apply helpers are shared (`shared/src/photoVision.ts`).
- Agent / MCP: `read_photo({ mode, attachmentId? , taskId? })` (no `attachmentId` = the task's newest photo of a fitting role) is in `WRITE_TOOLS` / `MCP_WRITE_TOOLS`: running the model on a private photo needs approval, and its result is only a reading — applying goes through `add_shopping_items` / `update_shopping_item`, approved again.
- Tests: `tests/photo-vision.test.ts` (stubbed model; Mongo and KDB), `shared/src/photoVision.test.ts`.

**Phase 4 follow-up (done):** `where_is({ item, store? })` (read tool, agent and MCP) answers from remembered spots, exact item first then a partial match, and lists the stores it knows; `get_shopping_list({ store })` adds each line's `location` and sorts by that store's walking order.

**Still to come in Phase 6:** wiring a shelf tag's aisle / bay into Phase 4 store locations. Barcode scanning stays optional / later.

### Phase 7 — Smarter groceries
- **Staples**: per-list "usual items" one tap to re-add.
- **Suggestions** from `shopping_trip` history ("you usually buy milk every ~7 days, last bought 9 days ago").
- Remember last price / store / category per item description per user.
- Notifications on shared lists ("Alex added 3 items", "Alex added a photo") via existing `notificationService`.
- Optional barcode scan (`expo-camera`) to recognise repeat items.

**Status: implemented, except barcode scan and photo notifications** (branch `claude/musing-swanson-dab028`). What landed:
- **Usual items** stored on the list task (`staples`, hidden from task JSON): `GET|PUT /api/tasks/:id/shopping/staples` (editor writes), `POST …/staples/add` (all or chosen ids; skips items already needed). Web: collapsible "Usual items" with Add all / Add selected / Save list as usual items; mobile: the same, tap to add one.
- **Suggestions** (`src/utils/shoppingCadence.ts`) from the list's `shopping_trip` history: needs 3+ purchases on different days, median interval, due at 0.9× the interval, dropped after 3× (stale). "Not now" (`POST …/suggestions/dismiss`) holds until the next interval has passed. Shown to editors only.
- **Item memory** (`itemMemories`, per user and item key, local-only, not replicated): last unit, price, store, category, last bought. Filled in on add (quick add, agent tools, per-item `POST /materials`) for fields the caller left out, and learned from adds, edits and finished trips. Shopping lists now also categorise new lines with the keyword categoriser on the REST route.
- **Notifications** `shopping_items_added` on shared `kind: 'shopping'` lists: project owner, collaborators and the list owner, never the actor; a burst within 10 minutes is one notification ("Sam added 3 items to Groceries"). Web bell and mobile notification text render it.
- Tests: `tests/shopping-groceries.test.ts`, `tests/shopping-learning.test.ts` (Mongo and KDB).

### Phase 8 — Offline concurrent shopping & photo sync
- **8a, done:** element-level keyed-array merge (`src/sync/keyed.ts`, wired into `merge.ts` / `engine.ts`) for task `materials` and `steps`, tests in `tests/sync-keyed-arrays.test.ts` (two devices + hub: different items, same item, different fields of one item, add vs add, delete vs edit, reorder vs append, steps, rollups recomputed, idempotent re-apply, pre-8a peers and persisted meta, randomized convergence). The engine is transport-agnostic, so this holds over HTTP, LAN and BLE alike. Open: subtask-nested lists stay atomic; executor check-offs through the hub need an element-aware authorizer rule (`src/sync/hub.ts`).
- **8b, done:** photo bytes between peers by `sha256` (`src/sync/blobs.ts`; tests `tests/sync-blobs.test.ts`, `tests/sync-blobs-hub.test.ts`, both also on KDB).
  - **Protocol:** `blobNeed` (which of these do you lack?), `blobGet` (send these), `blobPut` (here they are). A blob is `{sha256, variant: full | thumb}`; new photos record `thumbSha256` so a thumbnail can be fetched and verified on its own (older photos with a separate thumbnail have none, so only their full image moves). The engine's round runs first, so both sides know the same documents.
  - **Wi-Fi** (`LinkRpc` ops `blob.need/get/put`, run by `LanSyncCoordinator` after each round from the initiating end): full images and thumbnails. **Bluetooth:** thumbnails only, small answers (256 KB); the serving side refuses full images over a `ble` link too. A peer from before 8b answers `unknown op`; the round still succeeds.
  - **Hub:** `POST /api/sync/blobs/{need,get,put}`; `DeviceSyncClient({ blobs })` pulls what it lacks and pushes photos taken offline after every round (failures are in `status().lastBlobError`, never fail the round). Local mode (`src/local/sync.ts`) wires both.
  - **Access:** a blob is served, and stored, only for a live attachment in one of the caller's readable scopes (`HubAuthorizer.readableScopes()`, the same rule as a pull: viewers can read photos). Paired devices are one person's and trusted, as for documents.
  - **Integrity and privacy:** the received bytes must hash to the requested `sha256`, sniff as PNG/JPEG/WebP, and be unchanged by `stripImageMetadata` (stored photos were stripped and then hashed, so bytes that still carry EXIF/GPS cannot be genuine and are refused).
  - **Bounds:** per-blob limits are the upload limits (`PHOTO_MAX_BYTES`, `PHOTO_MAX_THUMB_BYTES`); at most 64 refs per request and 12 MB per answer or put; bytes are only stored under a document that references them. Bytes that overtake their document on a trusted link go to a bounded cache (64 entries / 16 MB, oldest evicted) and are stored when the document arrives; the hub never caches.
  - **Dedupe:** by hash on both sides — the same image on two photos moves once and is copied locally; a photo with no separate thumbnail is one blob; offering bytes the other side holds moves nothing.
  - **On the phone, done:** in offline mode the Expo app keeps photo files in its document folder (`mobile/src/local/photoStorage.ts`) and answers shopping and photos from its own database (`localShopping.ts`, `localPhotos.ts`); see `docs/iOS_Offline_Sync.md`.
  - **Over Bluetooth with another person's phone** only photos of shared projects are offered, sent or taken (`LanSyncOptions.blobScopes`).
  - **Executors' offline check-offs** pass the hub: it accepts a change to `materials` from an executor when the items are the same and only status and price paid differ, and they bought it themselves.
  - **Open:** bytes are fetched after a round, not on demand when a placeholder is opened.

### Explicitly later / out of scope
- Retailer integrations (live prices, stock, aisle data from store websites, online ordering/Instacart). **qtask never places orders or pays** — at most it hands off a list.
- Background location / geofenced "you're near Home Depot" reminders (needs always-on location; revisit only if wanted).
- External product/barcode databases; units conversion; pantry inventory tracking; video.

## 8. Open questions

1. **One grocery list per household or several** (per store)? Proposal: one list, filter by store; allow more lists if wanted.
2. **Should a project task be blocked until its materials are satisfied**, or only warned? Proposal: warn only.
3. **Warranty / insurance documents** (roof): are receipt photos (§5.5) enough, or do projects also need PDFs and other file types attached?
4. **Currency**: today prices are unit-less numbers. Fine while single-user; a project-level currency setting is cheap to add in Phase 0 if wanted.
5. **Executor vs editor for adding grocery items**: family members adding items need `editor` on the Household project under the proposed rule. Acceptable, or should `executor` also be allowed to *add* (not delete) items on `kind: 'shopping'` tasks?
6. **Photo storage budget**: keep full-size photos forever, or keep thumbnails only for finished grocery trips after N months? Project photos (roof, warranty, insurance) should probably be kept.
7. **Who sees store locations and walking order**: shared per project (household/crew learn together) as proposed, or private per user?
8. **Location detection**: is on-device, opt-in, foreground-only store matching acceptable, or leave location out entirely?

## 9. Per-item comments (decision, 2026-12-09)

"Did you get the milk?" belongs on the milk, not on the whole list. A `MaterialLine` is an element of an array on a task, while comments attach to documents (a task, or a subtask through `subtaskPath`), so where an item's conversation lives is a real choice.

### Options

1. **Use the line's `note`.** Already there, nothing to build. But it is one value with no author and no time, and it lives *inside* the `materials` array: two people answering each other at once is exactly the concurrent array write of §4 (one reply is lost online without the per-item endpoints, and offline until Phase 8). It also notifies nobody, and the question in the store is only useful if the person at home hears it. The note is the right place for "lactose free"; it is not a conversation. **Rejected as the answer, kept for what it is.**
2. **Promote lines to documents** (qshop's model: every item a task). It would also remove the array-merge hazard for good. It is the wrong trade here: every store (memory, Mongo, KDB) and migration, the sync engine and policy, the cost rollup and `derived.ts`, project shopping aggregation, the per-item endpoints and their save lock, the agent/MCP tools and both clients all assume lines live on the task. And it would make the Phase 8 keyed-array merge (branch `claude/shopping-sync-merge-103dd5`) pointless before it lands. Much too large to justify for comments; if lines ever become documents it should be for concurrency on its own merits. **Rejected.**
3. **A short-lived item chat** (messages stored on the line, or in `activities`, that disappear with the trip). Storing on the line has option 1's array problem. Storing in `activities` means a second, weaker comment system (no edit/delete, no threading, no notifications) next to the one we have. **Rejected.**
4. **Scope existing comments by line.** Add an optional `materialLineId` to the comment document, next to `subtaskPath` — the same move §3.5 made for photos (`Attachment.materialLineId`). Comments stay separate documents, so concurrent replies never collide and nothing touches the `materials` array or `src/sync/merge.ts`; threading, edit/delete, role checks, notifications, email and sync replication (comments are already replicated, §4) come for free. **Chosen.**

### Lifecycle (what was decided)

- **Scope:** a comment has `subtaskPath` (the node that owns the line, `[]` for the task itself) and `materialLineId`. Creating one checks the line exists on that node; a reply must be on the same line. The task's and a subtask's own comment threads exclude line comments (`materialLineId` absent); `GET /api/tasks/:id/comments?materialLineId=…` lists one line's thread and `?lines=all` every line comment of the task (for badges).
- **Notifications:** as for task comments (owner, assignee, parent author), plus whoever added the line and whoever bought it, and the payload names the item (`materialLineId`, `itemDescription`), so it reads *"Alex commented on Milk in Groceries"*.
- **Line deleted** (remove item, or a whole-list save or edit that drops it): its comments are deleted with it, like its photos (`reconcileLineComments` runs next to `reconcileTaskAttachments` after every task save).
- **Finish trip:** the conversation ends with the trip but is not lost. Comments on bought and skipped lines are **copied into the `shopping_trip` activity** on that line's entry (`items[].comments` / `skipped[].comments`: author, body (≤ 500 chars), time; at most 20 per line) and then deleted. Comments on lines still needed or on hand stay, because those lines stay. Unlike photos (§3.5), which keep living on the task, an item conversation unlinked onto the task would clutter the list's own thread forever with "got it" — so it goes to history instead, where `activities` already replicates and Phase 7 can read it.
- **Lines removed on a device** (local mode, offline sync, Bluetooth): a phone finishes an editor's trip or removes an item in its own database and pushes the task, and it knows nothing about comments. The hub's `afterApply` (`settleLineCommentsAfterSync` in `src/services/commentCascade.ts`, wired in `src/sync/runtime.ts` next to `applyHouseholds`) does the same as the REST path. Comments of lines that are gone go into the newest `shopping_trip` entry that lists the line, without duplicates if it runs again; comments of lines no trip lists are deleted. The deletes and the updated trip replicate back to devices. These are the server's own writes, so no hub rule changed. An executor's trip is finished by the server over REST and archived there; later pushes add nothing. A trip activity that arrives in a *later* push than the task that dropped its lines finds the comments already gone. Devices write the two together, so they normally travel in one push. Tests: `tests/shopping-item-comments-sync.test.ts`.
- **Phase 8:** unaffected. Comments never enter the `materials` array; element-level merge stays exactly as designed.
- **Known gap (same as existing subtask comments):** when a subtask moves to *another* task (promote/attach), its line comments are not carried along — the reconcile deletes them on the source task. Photos are moved; comments, line or subtask, are not yet.

### Deferred (recorded, not fixed)

- **Notify the item's assignee about comments on their item.** Today a question asked before anyone bought the item reaches only the list's owner and assignee and the item's adder, not the person who is out shopping. The data side is now unblocked: `MaterialLine.assigneeId` exists and the hub validates it (`assigneeReason` in `src/sync/authorizer.ts`). The change is to add the line's `assigneeId` to `item` in `commentService.createComment`.
- **Writing comments offline.** In local mode the mobile app's comment calls go to the server over HTTP: with no signal you cannot comment, and the alert is a bare "Could not send". Comments would need to go through the device database and the sync push.
- **Hub checks for pushed comments.** HTTP checks that `subtaskPath` exists, the reply depth, that a reply is in its parent's scope, the body length, and (with this change) that `materialLineId` exists and a reply stays on its line. The hub's `case 'comments'` checks none of these. No app pushes comments today; whoever makes comments writable offline needs them.
- **Notifications for comments that arrive by sync.** Notifications are created only in `commentService.createComment` (HTTP), so a pushed comment notifies nobody.
- **"Item not found" for an item added offline.** Commenting on an item added offline and not yet synced gets the server's 404. The mobile "not saved yet" guard compares against the device's own copy of the task in local mode, so it lets these through.
- **⚠ Rule mismatch, on main before this change: who may delete someone else's comment.** HTTP (`commentService.deleteComment`) allows an **editor** (`canEditProject`). The hub (`case 'comments'` in `src/sync/authorizer.ts`) requires a **manager**. No app can reach it today, but it is a real inconsistency between the two rule sets, not a missing check. It will bite whoever next makes comments writable offline: an editor's delete would work online and be refused when synced. Decide which rule is right, then make both paths agree.

