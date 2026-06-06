import { encryptDataApi } from "@/shared/encryption";
import { decryptData } from "@/shared/encryption";
import type {
  ImportDraft,
  SaveMenuImportResponse,
  SaveImportErrorEntry,
  ExpandedSaveItem,
} from "@/types/menuImport";
import {
  collectAllBlockingErrors,
  countExpandedItems,
  expandItemForSave,
} from "./draftSaveUtils";
import { refreshServerAccessToken } from "@/lib/server/refreshAccessToken";
import { fetchMenuSnapshot } from "./menuSnapshot";
import type { MenuSnapshot, MenuSnapshotItem } from "./menuSnapshot";
import {
  findMatchingCategory,
  findMatchingItemInCategory,
} from "./duplicateMatch";
import { MENU_IMPORT_SAVE_CONCURRENCY } from "./constants";
import { runWithConcurrency } from "./runWithConcurrency";

const VARIANT_NAME_SEP = " - ";

function buildServerApiKey(): string {
  const secretKey = process.env.NEXT_PUBLIC_SECRET_KEY as string;
  const utcTime = parseFloat((Date.now() / 1000).toFixed(3));
  const apiKey = `${secretKey}///${utcTime}`;
  return encryptDataApi(apiKey, secretKey);
}

function getBearerToken(subCookie: string | undefined): string | null {
  if (!subCookie) return null;
  const decoded = decryptData(subCookie) as { token?: string };
  return decoded?.token ?? null;
}

function buildHeaders(token: string, locale: string) {
  return {
    Authorization: `Bearer ${token}`,
    "X-API-KEY": buildServerApiKey(),
    "Accept-Language": locale,
    "Content-Type": "application/json",
  };
}

function extractCreatedEntityId(payload: unknown): number | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;

  const directId = record.id;
  if (typeof directId === "number" && Number.isFinite(directId)) return directId;
  if (typeof directId === "string" && directId.trim() !== "") {
    const parsed = Number.parseInt(directId, 10);
    if (Number.isFinite(parsed)) return parsed;
  }

  for (const key of ["data", "category", "item", "result"] as const) {
    const nested = record[key];
    if (nested && typeof nested === "object") {
      const nestedId = extractCreatedEntityId(nested);
      if (nestedId !== null) return nestedId;
    }
  }

  return null;
}

async function parseJsonResponse(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { parseError: true, preview: text.slice(0, 300) };
  }
}

function buildSummary(
  draft: ImportDraft,
  counts: {
    categoriesAdded: number;
    categoriesReused: number;
    categoriesFailed: number;
    itemsAdded: number;
    itemsUpdated: number;
    itemsSkippedDuplicate: number;
    itemsFailed: number;
  },
) {
  const categoriesRequested = draft.categories.filter((c) => c.items.length > 0)
    .length;
  const itemsRequested = countExpandedItems(draft);

  return {
    categoriesRequested,
    categoriesSaved: counts.categoriesAdded + counts.categoriesReused,
    categoriesFailed: counts.categoriesFailed,
    itemsRequested,
    itemsSaved: counts.itemsAdded + counts.itemsUpdated,
    itemsFailed: counts.itemsFailed,
    categoriesAdded: counts.categoriesAdded,
    categoriesReused: counts.categoriesReused,
    itemsAdded: counts.itemsAdded,
    itemsSkippedDuplicate: counts.itemsSkippedDuplicate,
    itemsUpdated: counts.itemsUpdated,
  };
}

function emptySummary(draft: ImportDraft) {
  return buildSummary(draft, {
    categoriesAdded: 0,
    categoriesReused: 0,
    categoriesFailed: 0,
    itemsAdded: 0,
    itemsUpdated: 0,
    itemsSkippedDuplicate: 0,
    itemsFailed: 0,
  });
}

function expandItemsCount(items: ImportDraft["categories"][0]["items"]): number {
  return items.reduce((s, item) => s + expandItemForSave(item).length, 0);
}

function resolveItemAction(
  saveItem: ExpandedSaveItem,
  categoryId: number,
  liveItems: MenuSnapshotItem[],
): "skip" | "update" | "create" {
  const meta = saveItem.duplicateMeta;

  if (meta?.resolution === "skip" || meta?.status === "exact_duplicate") {
    return "skip";
  }

  const match = findMatchingItemInCategory(
    saveItem.nameAr,
    saveItem.nameEn,
    saveItem.price,
    categoryId,
    liveItems,
  );

  if (match.kind === "exact") return "skip";

  if (match.kind === "price_conflict") {
    if (meta?.resolution === "update_price") return "update";
    return "skip";
  }

  return "create";
}

function getExistingItemIdForUpdate(
  saveItem: ExpandedSaveItem,
  categoryId: number,
  liveItems: MenuSnapshotItem[],
): number | null {
  if (saveItem.duplicateMeta?.existingItemId) {
    return saveItem.duplicateMeta.existingItemId;
  }
  const match = findMatchingItemInCategory(
    saveItem.nameAr,
    saveItem.nameEn,
    saveItem.price,
    categoryId,
    liveItems,
  );
  if (match.kind === "price_conflict") return match.existing.id;
  return null;
}

type ItemSaveOutcome =
  | { kind: "skipped" }
  | { kind: "added"; snapshotEntry: MenuSnapshotItem }
  | { kind: "updated"; itemId: number; price: number }
  | { kind: "failed"; error: SaveImportErrorEntry };

async function saveOneItem(
  saveItem: ExpandedSaveItem,
  categoryId: number,
  menuId: string,
  baseUrl: string,
  liveItems: MenuSnapshotItem[],
  authorizedFetch: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<ItemSaveOutcome> {
  const action = resolveItemAction(saveItem, categoryId, liveItems);

  if (action === "skip") {
    return { kind: "skipped" };
  }

  try {
    if (action === "update") {
      const existingId = getExistingItemIdForUpdate(
        saveItem,
        categoryId,
        liveItems,
      );
      if (!existingId) {
        return {
          kind: "failed",
          error: {
            refId: saveItem.refId,
            type: "item",
            nameAr: saveItem.nameAr,
            nameEn: saveItem.nameEn,
            reason: "update_failed",
            message: "Could not resolve existing item id",
          },
        };
      }

      const patchRes = await authorizedFetch(
        `${baseUrl}/menus/${menuId}/items/${existingId}`,
        {
          method: "PATCH",
          body: JSON.stringify({
            price: saveItem.price,
            isAvailable: saveItem.isAvailable,
          }),
        },
      );

      if (!patchRes.ok) {
        return {
          kind: "failed",
          error: {
            refId: saveItem.refId,
            type: "item",
            nameAr: saveItem.nameAr,
            nameEn: saveItem.nameEn,
            reason:
              patchRes.status === 405 ? "token_expired" : "update_failed",
            message: await patchRes.text().then((t) => t.slice(0, 200)),
          },
        };
      }

      return {
        kind: "updated",
        itemId: existingId,
        price: saveItem.price,
      };
    }

    const itemRes = await authorizedFetch(`${baseUrl}/menus/${menuId}/items`, {
      method: "POST",
      body: JSON.stringify({
        nameAr: saveItem.nameAr,
        nameEn: saveItem.nameEn,
        descriptionAr: saveItem.descriptionAr || undefined,
        descriptionEn: saveItem.descriptionEn || undefined,
        categoryId,
        price: saveItem.price,
        isAvailable: saveItem.isAvailable,
        ...(saveItem.imageUrl && {
          imageUrl: saveItem.imageUrl,
          image: saveItem.imageUrl,
        }),
      }),
    });

    if (!itemRes.ok) {
      return {
        kind: "failed",
        error: {
          refId: saveItem.refId,
          type: "item",
          nameAr: saveItem.nameAr,
          nameEn: saveItem.nameEn,
          reason: itemRes.status === 405 ? "token_expired" : "create_failed",
          message: await itemRes.text().then((t) => t.slice(0, 200)),
        },
      };
    }

    const parsed = await parseJsonResponse(itemRes);
    const newId = extractCreatedEntityId(parsed);
    const snapshotEntry: MenuSnapshotItem = {
      id: newId ?? -1,
      categoryId,
      nameAr: saveItem.nameAr,
      nameEn: saveItem.nameEn,
      price: saveItem.price,
    };

    return { kind: "added", snapshotEntry };
  } catch (err) {
    return {
      kind: "failed",
      error: {
        refId: saveItem.refId,
        type: "item",
        nameAr: saveItem.nameAr,
        nameEn: saveItem.nameEn,
        reason: "network_error",
        message: err instanceof Error ? err.message : "Unknown error",
      },
    };
  }
}

export async function executeMenuImportSave(
  draft: ImportDraft,
  menuId: string,
  locale: string,
  authToken: string | null,
  subCookie?: string | null,
): Promise<SaveMenuImportResponse & { refreshedSub?: string }> {
  const blockingErrors = collectAllBlockingErrors(draft);
  if (blockingErrors.length > 0) {
    return {
      ok: false,
      partial: false,
      summary: emptySummary(draft),
      errors: [],
      blockingErrors,
    };
  }

  if (!authToken) {
    return {
      ok: false,
      partial: false,
      summary: emptySummary(draft),
      errors: [
        {
          type: "category",
          reason: "unauthorized",
          message: "Missing auth token",
        },
      ],
    };
  }

  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL as string;
  const errors: SaveImportErrorEntry[] = [];

  let categoriesAdded = 0;
  let categoriesReused = 0;
  let categoriesFailed = 0;
  let itemsAdded = 0;
  let itemsSkippedDuplicate = 0;
  let itemsUpdated = 0;
  let itemsFailed = 0;

  let currentToken = authToken;
  let refreshedSub: string | undefined;

  const authorizedFetch = async (
    url: string,
    init?: RequestInit,
  ): Promise<Response> => {
    const doFetch = () =>
      fetch(url, {
        ...init,
        headers: buildHeaders(currentToken!, locale),
      });

    let response = await doFetch();
    if (response.status === 405 && subCookie) {
      const refreshed = await refreshServerAccessToken(subCookie);
      if (refreshed) {
        currentToken = refreshed.accessToken;
        refreshedSub = refreshed.encryptedSub;
        response = await doFetch();
      }
    }
    return response;
  };

  let liveSnapshot: MenuSnapshot;
  try {
    liveSnapshot = await fetchMenuSnapshot(menuId, baseUrl, authorizedFetch);
  } catch (err) {
    return {
      ok: false,
      partial: false,
      summary: emptySummary(draft),
      errors: [
        {
          type: "category",
          reason: "fetch_existing_failed",
          message: err instanceof Error ? err.message : "Failed to load menu",
        },
      ],
      ...(refreshedSub ? { refreshedSub } : {}),
    };
  }

  type PendingItem = { saveItem: ExpandedSaveItem; categoryId: number };

  const pendingItems: PendingItem[] = [];

  for (const category of draft.categories) {
    if (category.items.length === 0) continue;

    let categoryId: number | null = category.matchedCategoryId ?? null;

    if (categoryId) {
      categoriesReused++;
    } else {
      const existingCat = findMatchingCategory(
        category.nameAr,
        category.nameEn,
        liveSnapshot.categories,
      );
      if (existingCat) {
        categoryId = existingCat.id;
        categoriesReused++;
      }
    }

    if (!categoryId) {
      try {
        const catRes = await authorizedFetch(
          `${baseUrl}/menus/${menuId}/categories`,
          {
            method: "POST",
            body: JSON.stringify({
              nameAr: category.nameAr.trim() || category.nameEn.trim(),
              nameEn: category.nameEn.trim() || category.nameAr.trim(),
              isActive: true,
            }),
          },
        );

        const catParsed = await parseJsonResponse(catRes);

        if (!catRes.ok) {
          categoriesFailed++;
          errors.push({
            refId: category.id,
            type: "category",
            nameAr: category.nameAr,
            nameEn: category.nameEn,
            reason: catRes.status === 405 ? "token_expired" : "create_failed",
            message:
              typeof catParsed === "object" && catParsed !== null
                ? JSON.stringify(catParsed).slice(0, 200)
                : String(catParsed ?? "").slice(0, 200),
          });
          itemsFailed += expandItemsCount(category.items);
          continue;
        }

        categoryId = extractCreatedEntityId(catParsed);
        if (!categoryId) {
          categoriesFailed++;
          errors.push({
            refId: category.id,
            type: "category",
            nameAr: category.nameAr,
            nameEn: category.nameEn,
            reason: "invalid_response",
            message: "Category created without id",
          });
          itemsFailed += expandItemsCount(category.items);
          continue;
        }

        categoriesAdded++;
        liveSnapshot.categories.push({
          id: categoryId,
          nameAr: category.nameAr.trim() || category.nameEn.trim(),
          nameEn: category.nameEn.trim() || category.nameAr.trim(),
        });
      } catch (err) {
        categoriesFailed++;
        errors.push({
          refId: category.id,
          type: "category",
          nameAr: category.nameAr,
          nameEn: category.nameEn,
          reason: "network_error",
          message: err instanceof Error ? err.message : "Unknown error",
        });
        itemsFailed += expandItemsCount(category.items);
        continue;
      }
    }

    for (const item of category.items) {
      const expanded = expandItemForSave(item).filter(
        (e) => e.price !== null && Number.isFinite(e.price),
      );
      for (const saveItem of expanded) {
        pendingItems.push({ saveItem, categoryId });
      }
    }
  }

  const itemTasks = pendingItems.map(
    ({ saveItem, categoryId }) =>
      () =>
        saveOneItem(
          saveItem,
          categoryId,
          menuId,
          baseUrl,
          liveSnapshot.items,
          authorizedFetch,
        ),
  );

  const itemOutcomes = await runWithConcurrency(
    itemTasks,
    MENU_IMPORT_SAVE_CONCURRENCY,
  );

  for (const outcome of itemOutcomes) {
    if (outcome.kind === "skipped") {
      itemsSkippedDuplicate++;
    } else if (outcome.kind === "added") {
      itemsAdded++;
      if (outcome.snapshotEntry.id > 0) {
        liveSnapshot.items.push(outcome.snapshotEntry);
      }
    } else if (outcome.kind === "updated") {
      itemsUpdated++;
      const existing = liveSnapshot.items.find(
        (i) => i.id === outcome.itemId,
      );
      if (existing) existing.price = outcome.price;
    } else if (outcome.kind === "failed") {
      itemsFailed++;
      errors.push(outcome.error);
    }
  }

  const summary = buildSummary(draft, {
    categoriesAdded,
    categoriesReused,
    categoriesFailed,
    itemsAdded,
    itemsUpdated,
    itemsSkippedDuplicate,
    itemsFailed,
  });

  const ok = errors.length === 0;
  const partial =
    !ok &&
    (summary.categoriesSaved > 0 ||
      summary.itemsAdded > 0 ||
      summary.itemsUpdated > 0 ||
      summary.itemsSkippedDuplicate > 0);

  return {
    ok,
    partial,
    summary,
    errors,
    ...(refreshedSub ? { refreshedSub } : {}),
  };
}

export { getBearerToken, VARIANT_NAME_SEP };

