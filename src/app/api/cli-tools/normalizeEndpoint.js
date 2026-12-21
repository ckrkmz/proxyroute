export function stripTrailingSlashes(value) {
  let end = value.length;
  while (end && value[end - 1] === "/") end--;
  return value.slice(0, end);
}
