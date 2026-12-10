/**
 * The production Pages build pins one procurement group at start.
 *
 * A named group id is an override. The literal `head` means read the public
 * activation pointer once and pin that concrete group. An empty id is not a
 * read: continuous integration and any other build that does not ask for a
 * group keeps the committed copy. This never contacts a publisher.
 */
import {
  PROCUREMENT_GROUP_HEAD_PATH,
  PROCUREMENT_GROUP_HEAD_SCHEMA,
  PROCUREMENT_GROUP_ORIGIN,
  createHttpGroupTransport,
} from "../../site/procurement_release_reader.mjs";
import { PUBLIC_GROUP_ID_RE } from "../../worker/src/lib/data_plane_manifest.mjs";

const BUILD_USER_AGENT = "CityScrollPagesBuild/1.0 (+https://cityscroll.org)";

export function activeGroupIdFromHead(head) {
  const groupId = String(head?.group_id || "");
  if (head?.schema !== PROCUREMENT_GROUP_HEAD_SCHEMA || !PUBLIC_GROUP_ID_RE.test(groupId)) {
    throw new Error("the procurement activation pointer did not name a promoted group");
  }
  return groupId;
}

export async function resolveActiveProcurementGroup({
  origin = PROCUREMENT_GROUP_ORIGIN,
  fetchImpl,
} = {}) {
  if (typeof fetchImpl !== "function") throw new Error("a fetch implementation is required");
  const transport = createHttpGroupTransport({
    origin,
    fetchImpl: (url, init = {}) => fetchImpl(url, {
      ...init,
      headers: {
        Accept: "application/json",
        "User-Agent": BUILD_USER_AGENT,
        ...(init.headers || {}),
      },
    }),
  });
  let response;
  try {
    response = await transport(PROCUREMENT_GROUP_HEAD_PATH, { immutable: false });
  } catch (error) {
    throw new Error(`the procurement activation pointer is unreachable: ${error?.message || error}`);
  }
  if (!response?.ok) {
    throw new Error(`the procurement activation pointer answered ${response?.status ?? "no-status"}`);
  }
  let head;
  try {
    head = await response.json();
  } catch {
    throw new Error("the procurement activation pointer is not valid JSON");
  }
  return { groupId: activeGroupIdFromHead(head), selection: "activation_pointer" };
}
