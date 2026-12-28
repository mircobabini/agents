/**
 * system:promptSections contribution: the job types the current user may
 * queue, their input fields, and how to hand work off to the background.
 */
import { addFilter } from "@/lib/plugins/hooks";
import type { PluginPromptSection, WorkspacePolicyContext } from "@/lib/workspaces";
import { hasAnyJobGrant } from "./define";
import { jobsEnabled } from "./enabled";
import { jobsPromptSection } from "./prompt-text";
import { getJobUser, jobTypesForUser } from "./service";

declare global {
  var __agentsJobsPromptRegistered: boolean | undefined;
}

export function registerJobsPromptSection() {
  if (globalThis.__agentsJobsPromptRegistered) return;
  globalThis.__agentsJobsPromptRegistered = true;
  addFilter("system:promptSections", (sections: PluginPromptSection[], context?: WorkspacePolicyContext) => {
    const userId = context?.user?.userId;
    if (!userId || !jobsEnabled()) return sections;
    try {
      const user = getJobUser(userId);
      if (!user || !hasAnyJobGrant(user)) return sections;
      const types = jobTypesForUser(user).filter((t) => !t.promptHidden);
      if (!types.length) return sections;
      return [...sections, { id: "jobs", content: jobsPromptSection(types) }];
    } catch (error) {
      console.error("[jobs] prompt section failed", error);
      return sections;
    }
  });
}
