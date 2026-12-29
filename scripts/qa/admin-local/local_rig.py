"""The real engine on a throwaway database. TESTING=1: it never sends mail."""
import sys,os,io,asyncio,tempfile,json
root,out=sys.argv[1],sys.argv[2]
d=tempfile.mkdtemp(prefix="bfx-adm-")
for k in ("ENGINE_DATABASE_URL","SMTP_USER","SMTP_PASSWORD","RESEND_API_KEY","IMAP_USER","IMAP_PASSWORD"): os.environ[k]=""
os.environ.pop("ENGINE_DATABASE_URL",None)
os.environ.update(TESTING="1",NPPES_DISABLED="1",CONTACT_SEARCH_DISABLED="1",ENGINE_DATA_DIR=d,ENGINE_DB_PATH=d+"/e.db",ENGINE_API_KEY="local-e2e",OPENROUTER_API_KEY="",AUTOPILOT_HOLD_FOR_REVIEW="0")
sys.path.insert(0,root+"/services/automation-engine"); os.chdir(d)
from fastapi.testclient import TestClient
from PIL import Image,ImageDraw
import server
from database import NegotiationRepository as R
from engine import negotiator as n
c=TestClient(server.app,headers={"X-API-Key":"local-e2e"}); ids={}
def start(name):
    s=c.post("/api/negotiations/start",json={"audit_result":{"provider_name":"North Valley Hospital","patient_name":"Jordan Taylor","account_number":"QA-"+name,"total_billed":12450,"patient_due":4450,"issues":[]},"initial_offer":1168.12,"dispute_letter":"Dispute letter","hospital_email":"delivered@resend.dev","commitment_paid":True}).json()
    assert "id" in s, str(s)[:500]
    R.update_fields(s["id"],original_balance_due=4450.0); ids[name]=s["id"]; return s["id"]
svc=n.NegotiationService(api_key="")
def say(i,t,att=None): asyncio.run(svc.analyze_hospital_response(negotiation_id=i,hospital_message_text=t,sender_email="delivered@resend.dev",attachments=att))
for k in ("plain","paper","counter","close"): start(k)
h=start("held"); ph=[]
for p in range(5):
    im=Image.new("RGB",(600,800),"white"); ImageDraw.Draw(im).text((40,40),f"CORRECTED BILL page {p+1}",fill="black"); b=io.BytesIO(); im.save(b,"JPEG"); ph.append({"filename":f"page{p+1}.jpg","content":b.getvalue(),"media_type":"image/jpeg","kind":"image"})
R.update_fields(h,status="IN_REVIEW"); say(h,"The new bill is attached below",ph)
s=start("settle"); R.toggle_auto_pilot(s,False); say(s,"We can offer to reduce the balance to $3,000.00. Please confirm."); 
r=start("refused"); R.toggle_auto_pilot(r,False); say(r,"We have reviewed the account and the charges are correct. Your dispute is denied.")
for k,i in ids.items(): print(k,R.get_negotiation(i)["status"],flush=True)
json.dump(ids,open(out,"w")); print("ready",flush=True)
import uvicorn; uvicorn.run(server.app,host="127.0.0.1",port=8801,log_level="warning")
