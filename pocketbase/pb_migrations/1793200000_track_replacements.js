/// <reference path="../pb_data/types.d.ts" />

migrate((db) => {
  const dao = new Dao(db);
  const tracks = dao.findCollectionByNameOrId("tracks");
  tracks.schema.addField(new SchemaField({ name: "replacement_video_id", type: "text", options: { max: 11 } }));
  dao.saveCollection(tracks);
}, (db) => {
  const dao = new Dao(db);
  const tracks = dao.findCollectionByNameOrId("tracks");
  tracks.schema.removeField("replacement_video_id");
  dao.saveCollection(tracks);
});
