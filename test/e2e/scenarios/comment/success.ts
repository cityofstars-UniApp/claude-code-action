import eventPayload from "../../fixtures/events/issue-comment-ordinary.json";
import { createMockContext } from "../../../mockContext";
import { defineLocalScenario } from "../../scenario";

const context = createMockContext({
  eventName: "issue_comment",
  eventAction: "created",
  actor: "test-actor",
  payload: eventPayload as any,
  entityNumber: 456,
  isPR: false,
});

export const scenario = defineLocalScenario({
  flow: "comment",
  case: "success",
  context,
  headFiles: [
    {
      path: "src/example.ts",
      content: "export const example = true;\n",
    },
  ],
  expect: {
    runStatus: "succeeded",
    toolFailureCount: 0,
    publicationStatus: "published",
    commentCount: 1,
    nodeStatuses: {
      "comment-agent": "succeeded",
      "publish-reply": "succeeded",
    },
  },
});
