import { createClient } from "redis";
export const createRedisClient =()=>
    createClient({ url: process.env.REDIS_URL })