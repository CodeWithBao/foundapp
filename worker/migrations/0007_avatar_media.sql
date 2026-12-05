-- New profile images are purpose-marked at upload, never promoted from
-- legacy/general media. This also excludes previously removed evidence.
ALTER TABLE uploaded_images ADD COLUMN purpose TEXT NOT NULL DEFAULT 'general'
  CHECK (purpose IN ('general', 'avatar'));

CREATE TRIGGER uploaded_media_purpose_is_immutable
BEFORE UPDATE OF purpose ON uploaded_images
WHEN NEW.purpose <> OLD.purpose
BEGIN
  SELECT RAISE(ABORT, 'uploaded image purpose cannot change');
END;

-- The public avatar URL may already have been seen. Never let that upload
-- become evidence, even after an avatar replacement, and guard all writers
-- at the database boundary as well as on the normal Worker write path.
CREATE TRIGGER claim_avatar_evidence_insert
BEFORE INSERT ON claim_evidences
WHEN EXISTS (SELECT 1 FROM uploaded_images m WHERE m.purpose = 'avatar'
  AND NEW.image_url = '/api/v1/uploads/' || m.id)
BEGIN
  SELECT RAISE(ABORT, 'avatar upload cannot be evidence');
END;

CREATE TRIGGER claim_avatar_evidence_update
BEFORE UPDATE OF image_url ON claim_evidences
WHEN EXISTS (SELECT 1 FROM uploaded_images m WHERE m.purpose = 'avatar'
  AND NEW.image_url = '/api/v1/uploads/' || m.id)
BEGIN
  SELECT RAISE(ABORT, 'avatar upload cannot be evidence');
END;

CREATE TRIGGER handover_avatar_evidence_insert
BEFORE INSERT ON handover_records
WHEN EXISTS (SELECT 1 FROM uploaded_images m WHERE m.purpose = 'avatar' AND (
  NEW.evidence_image = '/api/v1/uploads/' || m.id OR EXISTS (
    SELECT 1 FROM json_each(NEW.evidence_images) image
    WHERE image.type = 'text' AND image.value = '/api/v1/uploads/' || m.id)))
BEGIN
  SELECT RAISE(ABORT, 'avatar upload cannot be evidence');
END;

CREATE TRIGGER handover_avatar_evidence_update
BEFORE UPDATE OF evidence_image, evidence_images ON handover_records
WHEN EXISTS (SELECT 1 FROM uploaded_images m WHERE m.purpose = 'avatar' AND (
  NEW.evidence_image = '/api/v1/uploads/' || m.id OR EXISTS (
    SELECT 1 FROM json_each(NEW.evidence_images) image
    WHERE image.type = 'text' AND image.value = '/api/v1/uploads/' || m.id)))
BEGIN
  SELECT RAISE(ABORT, 'avatar upload cannot be evidence');
END;

CREATE TRIGGER protect_current_avatar
BEFORE DELETE ON uploaded_images
WHEN OLD.purpose = 'avatar' AND EXISTS (SELECT 1 FROM users
  WHERE id = OLD.user_id AND avatar_url = '/api/v1/uploads/' || OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'avatar upload is in use');
END;
