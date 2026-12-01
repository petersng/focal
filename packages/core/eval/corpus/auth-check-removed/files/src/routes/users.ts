import { db } from "../db";
import { assertAdmin } from "../guards";

export async function deleteUser(req: Request, id: number): Promise<void> {
  await db.user.delete({ where: { id } });
}
