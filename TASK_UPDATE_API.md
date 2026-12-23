# Sakura Task Update API (`next-action`)

Captured live from `https://task.netizen.cloud/sakura/projects/OC/tasks/T_OC_321` on `2026-12-23`.

- **Endpoint**: `POST https://task.netizen.cloud/sakura/projects/{projectId}/tasks/{taskId}`
- **`next-action` header**: `40a8e097496356ebe46ace1db818eb7261f141a2f8`
- **`Content-Type`**: `text/plain;charset=UTF-8`
- **`next-router-state-tree`**:
  `%5B%22%22%2C%7B%22children%22%3A%5B%22projects%22%2C%7B%22children%22%3A%5B%5B%22projectId%22%2C%22{projectId}%22%2C%22d%22%2Cnull%5D%2C%7B%22children%22%3A%5B%22tasks%22%2C%7B%22children%22%3A%5B%5B%22taskId%22%2C%22{taskId}%22%2C%22d%22%2Cnull%5D%2C%7B%22children%22%3A%5B%22__PAGE__%22%2C%7B%7D%2Cnull%2Cnull%2C0%5D%7D%2Cnull%2Cnull%2C4%5D%7D%2Cnull%2Cnull%2C8%5D%7D%2Cnull%2Cnull%2C12%5D%7D%2Cnull%2Cnull%2C12%5D%7D%2Cnull%2Cnull%2C24%5D`
- **Body**: JSON array containing the full task object `[{ "id": "T_OC_XXX", "activities": [ ... ] }]` (HTTP `200`).
