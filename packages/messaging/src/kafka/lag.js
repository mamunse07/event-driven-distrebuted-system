/**
 * Consumer lag = (latest offset of the partition) − (committed offset of the group).
 * "How many records has the group not finished yet" — per partition, because one hot or
 * stuck partition hides behind a healthy total.
 *
 * @returns {Promise<{ total: number, partitions: { topic: string, partition: number, end: number, committed: number, lag: number }[] }>}
 */
export async function consumerLag(admin, { groupId, topics }) {
  let committed = [];
  try {
    committed = await admin.fetchOffsets({ groupId, topics });
  } catch (err) {
    if (!/GROUP_ID_NOT_FOUND/.test(err.type ?? err.message)) throw err; // a group that never committed = lag is everything
  }
  const rows = [];
  for (const topic of topics) {
    const ends = await admin.fetchTopicOffsets(topic);
    const groupTopic = committed.find((t) => t.topic === topic);
    for (const { partition, high } of ends) {
      const c = groupTopic?.partitions.find((p) => p.partition === partition)?.offset ?? '-1';
      const end = Number(high);
      // -1 = the group never committed here: everything up to `end` is still to do
      const done = Number(c) < 0 ? 0 : Number(c);
      rows.push({ topic, partition, end, committed: Number(c), lag: Math.max(0, end - done) });
    }
  }
  return { total: rows.reduce((s, r) => s + r.lag, 0), partitions: rows };
}
