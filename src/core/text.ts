/** Text for one terminal line: control characters and runs of white space become one space. */
export const oneLine = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').trim();

/** A commit id as a person reads it: its first 12 characters. */
export const shortSha = (sha: string): string => sha.slice(0, 12);
