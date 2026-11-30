/** Test enumeration of the direct Recipe files of active Skills; the product resolves exact identities only. */

import { existsSync, readdirSync } from "node:fs";
import { basename, extname, join } from "node:path";

import type { ActiveSkillRecipeContext } from "../../lib/recipes-references.ts";

export interface SkillRecipeFile { identity: string; file: string }

export function listSkillRecipes(context: ActiveSkillRecipeContext): SkillRecipeFile[] {
  return Object.entries(context.namespaces).flatMap(([skill, roots]) => roots.flatMap(root => !existsSync(root) ? [] :
    readdirSync(root, { withFileTypes: true }).filter(entry => entry.isFile() && /\.(?:json|md)$/u.test(entry.name))
      .map(entry => ({ identity: `${skill}/${basename(entry.name, extname(entry.name))}`, file: join(root, entry.name) }))))
    .sort((left, right) => left.identity.localeCompare(right.identity));
}
