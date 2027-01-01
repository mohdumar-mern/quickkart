// mongosh runs inside the member, where the Compose DNS name is resolvable.
const hello = db.hello();
if (!hello.setName && hello.isreplicaset) {
  rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: 'mongo:27017' }] });
}
quit(hello.setName === 'rs0' && hello.isWritablePrimary ? 0 : 1);
