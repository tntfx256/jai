/** Keep unchanged message nodes mounted while a reply streams. */
export function createTranscriptRenderer(container) {
  const rows = new Map();
  return (messages) => {
    const stayAtEnd = container.scrollHeight - container.scrollTop - container.clientHeight < 60;
    const scroll = container.scrollTop;
    const present = new Set();
    messages.forEach((message, index) => {
      present.add(message.id);
      let row = rows.get(message.id);
      if (!row) {
        const node = document.createElement("article");
        const author = document.createElement("strong");
        const content = document.createElement("div");
        node.append(author, content);
        row = {
          node,
          author,
          content,
          role: undefined,
          text: undefined,
          error: undefined,
          errorNode: null,
        };
        rows.set(message.id, row);
      }
      if (row.role !== message.role) {
        const user = message.role === "user";
        row.node.className = user ? "message user" : "message";
        row.author.textContent = user ? "You" : "JAI";
        row.role = message.role;
      }
      const text = message.content || (message.status === "streaming" ? "Working…" : "");
      if (row.text !== text) {
        row.content.textContent = text;
        row.text = text;
      }
      const error = message.error || "";
      if (row.error !== error) {
        if (error) {
          if (!row.errorNode) {
            row.errorNode = document.createElement("small");
            row.node.append(row.errorNode);
          }
          row.errorNode.textContent = error;
        } else if (row.errorNode) {
          row.errorNode.remove();
          row.errorNode = null;
        }
        row.error = error;
      }
      if (container.children[index] !== row.node)
        container.insertBefore(row.node, container.children[index] ?? null);
    });
    for (const [id, row] of rows) {
      if (!present.has(id)) {
        row.node.remove();
        rows.delete(id);
      }
    }
    container.scrollTop = stayAtEnd ? container.scrollHeight : scroll;
  };
}
