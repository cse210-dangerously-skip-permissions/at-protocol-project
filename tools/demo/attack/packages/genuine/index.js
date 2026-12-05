// Merge two settings objects; the right side wins.
export default function safeMerge(left, right) {
  return { ...left, ...right };
}
