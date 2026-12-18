import { handleTimerApi } from "../lib/vercel-handler.mjs";

export default function handler(req, res) {
  return handleTimerApi(req, res, {
    method: "POST",
    action: (store) => store.toggle(),
  });
}
