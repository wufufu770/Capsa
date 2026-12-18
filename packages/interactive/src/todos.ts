import {
  deleteTodo,
  insertTodo,
  listTodos,
  type StateStore,
  type TodoRow,
  updateTodo,
} from "@capsa/state-store";

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export async function createTodo(
  store: StateStore,
  input: { taskId: string; content: string; status?: TodoStatus },
): Promise<TodoRow> {
  const now = new Date().toISOString();
  return store.immediate((db) => {
    const position = listTodos(db, input.taskId).length;
    const todoId = insertTodo(db, {
      taskId: input.taskId,
      position,
      content: input.content,
      ...(input.status === undefined ? {} : { status: input.status }),
      now,
    });
    const row = listTodos(db, input.taskId).find((item) => item.todo_id === todoId);
    if (!row) throw new Error("Todo was not stored.");
    return row;
  });
}

export async function readTodos(store: StateStore, taskId: string): Promise<TodoRow[]> {
  return store.immediate((db) => listTodos(db, taskId));
}

export async function editTodo(
  store: StateStore,
  input: { todoId: string; content?: string; status?: TodoStatus },
): Promise<void> {
  const now = new Date().toISOString();
  await store.immediate((db) => {
    updateTodo(db, input.todoId, {
      ...(input.content === undefined ? {} : { content: input.content }),
      ...(input.status === undefined ? {} : { status: input.status }),
      now,
    });
  });
}

export async function removeTodo(store: StateStore, taskId: string, todoId: string): Promise<void> {
  await store.immediate((db) => {
    deleteTodo(db, taskId, todoId);
  });
}
