// Rows read with node:sqlite are typed per column only at run time. The engine reads them as untyped records and gives
// them types where it turns them into chats, messages and events, so get() and all() return any here.
import "node:sqlite";
declare module "node:sqlite" {
  interface StatementSync {
    get(...anonymousParameters: SQLInputValue[]): any;
    all(...anonymousParameters: SQLInputValue[]): any[];
  }
}
