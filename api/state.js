import { handleTimerApi } from "../lib/vercel-handler.mjs";

export default function handler(req, res) {
  return handleTimerApi(req, res, {
    method: "GET",
    action: (store) => store.getSnapshot(),
  });
}
