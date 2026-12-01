"""Remote ComfyUI: run labelled workflows on the user's own RunPod pod.

Separate from the Kie and PiAPI ledger in ``backend/byok``. Everything a pod
answers is untrusted, and the pod's URL never leaves the backend.
"""

# ``provider`` of these jobs in the job store. ``service`` alone runs, resumes
# and settles them; ``backend.byok.service`` leaves them alone.
PROVIDER = "remote_comfyui"
