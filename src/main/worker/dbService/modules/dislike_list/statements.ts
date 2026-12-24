import { getDB } from '../../db'
import { prepareStatement } from '../../statementCache'

/**
 * 创建不喜欢列表查询语句
 * @returns 查询语句
 */
export const createQueryStatement = () => {
  return prepareStatement<[]>(getDB(), `
    SELECT "content"
    FROM dislike_list
    WHERE "type"='music'
  `)
}

/**
 * 创建不喜欢记录插入语句
 * @returns 插入语句
 */
export const createInsertStatement = () => {
  return prepareStatement<[LX.DBService.DislikeInfo]>(getDB(), `
    INSERT INTO "main"."dislike_list" ("type", "content")
    VALUES ('music', @content)`)
}

/**
 * 创建不喜欢记录清空语句
 * @returns 清空语句
 */
export const createClearStatement = () => {
  return prepareStatement<[]>(getDB(), `
    DELETE FROM "main"."dislike_list"
  `)
}

// /**
//  * 创建不喜欢记录删除语句
//  * @returns 删除语句
//  */
// export const createDeleteStatement = () => {
//   const db = getDB()
//   return db.prepare<[bigint]>(`
//     DELETE FROM "main"."dislike_list"
//     WHERE "id"=?
//   `)
// }

// /**
//  * 创建不喜欢记录更新语句
//  * @returns 更新语句
//  */
// export const createUpdateStatement = () => {
//   const db = getDB()
//   return db.prepare<[LX.DBService.DislikeInfo]>(`
//     UPDATE "main"."dislike_list"
//     SET "name"=@name, "singer"=@singer
//     WHERE "id"=@id
//   `)
// }

