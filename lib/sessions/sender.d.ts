export const SENDER_NOTE: string;
export function cleanSenderName(name: unknown): string | null;
export function tagSender(text: string, name: string | null | undefined): string;
export function stripSender(text: string): { text: string; from: string | null };
export function splitCoalescedSenders(text: string): Array<{ text: string; from: string | null }>;
export function stripLaunchContext(text: string): string;
