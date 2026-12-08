// A stop in the address bar: "id|global_id|name", so a shared link needs no lookup
export const stopParam = (s) => encodeURIComponent([s.id, s.global_id || "", s.name].join("|"));

// The stop back from URLSearchParams (already decoded); null when missing or malformed
export const stopFromParam = (value) => {
  const [id, globalId, ...name] = (value || "").split("|");
  if (!id || !name.length) return null;
  return { id, ...(globalId && { global_id: globalId }), name: name.join("|") };
};
