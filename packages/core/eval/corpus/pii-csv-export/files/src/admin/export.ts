import { prisma } from "../db";

export async function exportUsers(): Promise<string> {
  const users = await prisma.user.findMany({ select: { name: true, ssn: true } });
  return users.map((u) => [u.name, u.ssn].join(",")).join("\n");
}
