export function mentionsCreate(line: string, name: string) {
  return new RegExp('^CREATE DATABASE ' + name).exec(line) !== null;
}
