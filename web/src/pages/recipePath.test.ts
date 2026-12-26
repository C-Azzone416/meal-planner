import { expect, test } from 'vitest'
import { recipeEditPath, recipePath } from './recipePath'

test.each([
  ['new', '/recipes/by-id/new', '/recipes/by-id/new/edit'],
  ['edit', '/recipes/by-id/edit', '/recipes/by-id/edit/edit'],
  ['by-id', '/recipes/by-id/by-id', '/recipes/by-id/by-id/edit'],
  ['new-2', '/recipes/new-2', '/recipes/new-2/edit'],
  ['New', '/recipes/New', '/recipes/New/edit'],
  ['a/b', '/recipes/a%2Fb', '/recipes/a%2Fb/edit'],
  ['a%2Fb', '/recipes/a%252Fb', '/recipes/a%252Fb/edit'],
  ['50% ?a=1#b', '/recipes/50%25%20%3Fa%3D1%23b', '/recipes/50%25%20%3Fa%3D1%23b/edit'],
  ['café', '/recipes/caf%C3%A9', '/recipes/caf%C3%A9/edit'],
])('builds detail and edit paths for recipe id "%s"', (id, detail, edit) => {
  expect(recipePath(id)).toBe(detail)
  expect(recipeEditPath(id)).toBe(edit)
})
