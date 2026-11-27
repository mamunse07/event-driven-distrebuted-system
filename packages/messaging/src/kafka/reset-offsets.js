/**
 * Move a consumer group's committed offsets — the mechanism behind REPLAY (Part 11.6).
 *
 *   to: 'earliest'  → re-read everything the topic still retains
 *   to: Date        → re-read from the first record at/after that time (e.g. "since the bad deploy")
 *
 * The group must have NO active members (stop the workers first). Otherwise the members'
 * own commits overwrite ours within seconds — and Kafka rejects commits from a non-member
 * of an active group anyway.
 */
export async function resetGroupOffsets(kafka, admin, { groupId, topic, to }) {
  const [group] = (await admin.describeGroups([groupId])).groups;
  if (group && group.members.length > 0) {
    throw new Error(`group ${groupId} has ${group.members.length} active member(s) — stop them first`);
  }
  const offsets = to === 'earliest'
    ? (await admin.fetchTopicOffsets(topic)).map(({ partition, low }) => ({ partition, offset: low }))
    : (await admin.fetchTopicOffsetsByTimestamp(topic, to.getTime())).map(({ partition, offset }) => ({ partition, offset }));

  const consumer = kafka.consumer({ kafkaJS: { groupId, autoCommit: false } });
  await consumer.connect();
  try {
    await consumer.commitOffsets(offsets.map(({ partition, offset }) => ({ topic, partition, offset: String(offset) })));
  } finally {
    await consumer.disconnect();
  }
  return offsets;
}
