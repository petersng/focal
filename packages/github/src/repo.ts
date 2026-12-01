/** `owner/repo` as GitHub allows it; `.` and `..` are not repo names. */
export const REPO_PATTERN = /^[A-Za-z0-9_][\w.-]*\/(?!\.{1,2}$)[\w.-]+$/;
/** A GitHub user or org login. */
export const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
