import { createApp } from "../src/app.js";

export const config = {
  runtime: "edge",
};

const app = createApp(
  typeof process !== "undefined" && process.env ? process.env : {},
);

export default function vercelEdgeHandler(request: Request): Promise<Response> {
  return app.fetch(request);
}
