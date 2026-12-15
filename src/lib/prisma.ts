import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()

export const getPrisma = () => {
  if ( prisma ) {
    return prisma
  }
  return new PrismaClient()
}