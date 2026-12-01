import { prisma } from "./db";

export async function searchUsers(term: string) {
  return prisma.$queryRawUnsafe(`SELECT id, name FROM "User" WHERE name ILIKE '%${term}%'`);
}
